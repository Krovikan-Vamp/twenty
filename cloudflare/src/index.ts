import { DurableObject } from "cloudflare:workers";
import { classify, Streams } from "./background";
import { devContainer } from "./dev-container";
import { answerPublic, DISCOVERY_PATHS, discoveryResponse, isDiscovery, isPublic } from "./public-paths";
import { wakingPage } from "./waking-page";

const PORT = 3000;
// Everything together uses about 1.6 GB idle. CPU is billed by use, so two vCPUs
// mostly buy a faster cold start.
const INSTANCE = { vcpu: 2, memoryMib: 6144, diskMb: 8000 };
// Stop the container after this long without a real request (IDLE_SECONDS overrides).
const DEFAULT_IDLE_MS = 10 * 60 * 1000;
// Platform backstop, in case our own idle alarm never fires.
const BACKSTOP_MS = 60 * 60 * 1000;
// How long the container gets to finish requests and save to R2 before a hard stop.
const STOP_GRACE_MS = 120 * 1000;
// The first start creates the database; upgrades migrate it. Both take minutes.
const START_TIMEOUT_MS = 10 * 60 * 1000;
// How long an API request waits for a cold start before it gets a 503.
const REQUEST_WAIT_MS = 90 * 1000;
// After a failed start, wait before trying again so a broken setup does not loop.
const RETRY_AFTER_FAILURE_MS = 30 * 1000;
const SIGTERM = 15;

// Paths that may wake the container. Anything else gets the waking page or a 503.
const WAKES =
	/^\/(graphql|metadata|admin-panel|rest|auth|oauth|\.well-known\/oauth[\w-]*|client-config|open-api|mcp|webhooks|s|apps?|application-registration-claim|cloudflare|emailing|files?|file-upload|public-assets|assets|images)(\/|$)/;

export class Crm extends DurableObject<Env> {
	private starting: Promise<void> | undefined;
	private stopping: Promise<void> | undefined;
	private monitoring: Promise<void> | undefined;
	private ready = false;
	private failedAt = 0;
	private lastStored = 0;
	private inFlight = 0;
	private streams = new Streams();

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		if (this.container.running) {
			// This object restarted (deploy, eviction) while its container kept running.
			void ctx.blockConcurrencyWhile(async () => {
				await this.container.setInactivityTimeout(BACKSTOP_MS);
				this.ready = await this.healthy();
			});
			this.observeExit();
		}
	}

	private get idleMs(): number {
		const seconds = Number(this.env.IDLE_SECONDS);
		return seconds > 0 ? seconds * 1000 : DEFAULT_IDLE_MS;
	}

	private fake: Container | undefined;

	private get container(): Container {
		const container = this.ctx.container;
		if (container) return container;
		if (this.env.DEV_UPSTREAM) return (this.fake ??= devContainer(this.env.DEV_UPSTREAM));
		throw new Error("No container is configured for this Durable Object");
	}

	private get awake(): boolean {
		return this.ready && !this.stopping && this.container.running;
	}

	// ---------------------------------------------------------------- requests

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);

		if (url.pathname === "/__wake") {
			if (request.method !== "POST") return new Response(null, { status: 405 });
			await this.touch();
			if (!this.awake) this.ctx.waitUntil(this.ensureRunning().catch(() => {}));
			return Response.json({ ready: this.awake, error: !this.awake && this.recentlyFailed() });
		}

		if (isDiscovery(url.pathname)) {
			const saved = this.ctx.storage.kv.get<string>(`discovery:${url.pathname}`);
			if (saved) return discoveryResponse(saved);
		}

		const background = await classify(request, url);
		if (background) {
			if (!this.awake) {
				return background.kind === "stream" ? this.streams.park() : Response.json({ data: background.data });
			}
			const response = await this.forward(request, url);
			return background.kind === "stream" ? this.streams.relay(response) : response;
		}

		if (!this.awake) {
			if (request.method === "GET" && request.headers.get("Accept")?.includes("text/html")) return wakingPage();
			if (!WAKES.test(url.pathname)) return unavailable();
			await this.touch();
			const up = await Promise.race([
				this.ensureRunning().then(
					() => true,
					() => false,
				),
				scheduler.wait(REQUEST_WAIT_MS).then(() => false),
			]);
			if (!up) return unavailable();
		}

		// Rejected calls to a public path must not keep the container awake.
		const open = isPublic(url.pathname);
		if (!open) await this.touch();
		this.inFlight++;
		try {
			const response = await this.forward(request, url);
			if (!open || response.ok) await this.touch();
			return response;
		} finally {
			this.inFlight--;
		}
	}

	private forward(request: Request, url: URL): Promise<Response> {
		// The host does not affect routing here, but it becomes the Host header, which
		// Twenty compares with Origin.
		const target = new URL(url.pathname + url.search, this.env.SERVER_URL);
		target.protocol = "http:";
		return this.container.getTcpPort(PORT).fetch(new Request(target, request), { redirect: "manual" });
	}

	// Save the OAuth discovery documents, so they can be served while asleep. They
	// change only with the Twenty version, hence once per start.
	private async saveDiscovery(): Promise<void> {
		const { host, protocol } = new URL(this.env.SERVER_URL);
		for (const path of DISCOVERY_PATHS) {
			const response = await this.container.getTcpPort(PORT).fetch(`http://${host}${path}`, {
				headers: { "X-Forwarded-Host": host, "X-Forwarded-Proto": protocol.slice(0, -1) },
			});
			if (!response.ok) throw new Error(`${path} answered ${response.status}`);
			this.ctx.storage.kv.put(`discovery:${path}`, await response.text());
		}
	}

	// Called by the daily Cron Trigger: run overdue jobs and write a backup.
	async daily(): Promise<string> {
		await this.touch();
		await this.ensureRunning();
		const process = await this.container.exec(["/twentyflare/backup.sh"], {
			env: this.storageEnv(),
			stderr: "combined",
		});
		const output = await process.output();
		const text = new TextDecoder().decode(output.stdout).trim();
		if (output.exitCode !== 0) throw new Error(`Backup failed (${output.exitCode}): ${text}`);
		return text;
	}

	// Stop the container now, saving everything to R2 first.
	async sleep(): Promise<void> {
		await this.stop();
	}

	async status(): Promise<Record<string, unknown>> {
		const last = this.ctx.storage.kv.get<number>("lastActivity") ?? 0;
		const alarm = await this.ctx.storage.getAlarm();
		return {
			version: this.env.CF_VERSION?.id ?? "dev",
			running: this.container.running,
			ready: this.awake,
			openTabs: this.streams.size,
			lastStartMs: this.ctx.storage.kv.get<number>("lastStartMs") ?? null,
			idleSeconds: last ? Math.round((Date.now() - last) / 1000) : null,
			alarmInSeconds: alarm === null ? null : Math.round((alarm - Date.now()) / 1000),
		};
	}

	// --------------------------------------------------------------- lifecycle

	private storageEnv(): Record<string, string> {
		return {
			R2_BUCKET: this.env.R2_BUCKET,
			R2_ENDPOINT: this.env.R2_ENDPOINT,
			AWS_ACCESS_KEY_ID: this.env.R2_ACCESS_KEY_ID,
			AWS_SECRET_ACCESS_KEY: this.env.R2_SECRET_ACCESS_KEY,
		};
	}

	private containerEnv(): Record<string, string> {
		const env: Record<string, string> = {
			...this.storageEnv(),
			SERVER_URL: this.env.SERVER_URL,
			APP_SECRET: this.env.APP_SECRET,
			ENCRYPTION_KEY: this.env.ENCRYPTION_KEY,
			// Only this object can reach the container, and the Worker sets X-Forwarded-*.
			TRUST_PROXY: "1",
			TELEMETRY_ENABLED: "false",
		};
		// Pass any EMAIL_* variable or secret straight to Twenty.
		for (const [key, value] of Object.entries(this.env)) {
			if (key.startsWith("EMAIL_") && typeof value === "string" && value) env[key] = value;
		}
		return env;
	}

	private recentlyFailed(): boolean {
		return Date.now() - this.failedAt < RETRY_AFTER_FAILURE_MS;
	}

	private ensureRunning(): Promise<void> {
		if (this.awake) return Promise.resolve();
		if (!this.starting && this.recentlyFailed()) return Promise.reject(new Error("The last start failed"));
		this.starting ??= this.startAndWait()
			.catch((error) => {
				this.failedAt = Date.now();
				console.error("start failed", error);
				throw error;
			})
			.finally(() => {
				this.starting = undefined;
			});
		return this.starting;
	}

	private async startAndWait(): Promise<void> {
		// A stop in progress must finish saving to R2 before a new start restores from it.
		if (this.stopping) await this.stopping;

		const container = this.container;
		const began = Date.now();
		const fresh = !container.running;
		if (fresh) {
			container.start({
				image: container.images.twenty,
				instance: INSTANCE,
				enableInternet: true,
				env: this.containerEnv(),
			});
		}
		this.observeExit();
		await container.setInactivityTimeout(BACKSTOP_MS);

		while (Date.now() - began < START_TIMEOUT_MS) {
			if (await this.healthy()) {
				this.ready = true;
				if (fresh) this.ctx.storage.kv.put("lastStartMs", Date.now() - began);
				await this.touch();
				this.ctx.waitUntil(this.saveDiscovery().catch((error) => console.error("discovery not saved", error)));
				this.streams.end(); // open tabs move from their parked stream to the real one
				return;
			}
			if (!container.running) throw new Error("The container exited while starting");
			await scheduler.wait(250);
		}
		await container.destroy("start timed out");
		throw new Error("Twenty did not become ready in time");
	}

	private async healthy(): Promise<boolean> {
		try {
			const response = await this.container
				.getTcpPort(PORT)
				.fetch("http://container/healthz", { signal: AbortSignal.timeout(2000) });
			await response.body?.cancel();
			return response.ok;
		} catch {
			return false;
		}
	}

	private observeExit(): void {
		if (this.monitoring) return;
		this.monitoring = this.container
			.monitor()
			.then(() => console.log("container exited cleanly"))
			.catch((error) => console.error("container exited with an error", error))
			.finally(() => {
				this.monitoring = undefined;
				this.ready = false;
				this.streams.end();
			});
		this.ctx.waitUntil(this.monitoring);
	}

	// Record a real request. Background traffic from open tabs never calls this.
	private async touch(): Promise<void> {
		const now = Date.now();
		// Throttle writes; the alarm only needs roughly-right timing.
		if (now - this.lastStored > 15_000) {
			this.lastStored = now;
			this.ctx.storage.kv.put("lastActivity", now);
			if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(now + this.idleMs);
		}
	}

	async alarm(): Promise<void> {
		if (!this.container.running) return;
		const last = this.ctx.storage.kv.get<number>("lastActivity") ?? 0;
		const idleFor = Date.now() - last;
		if (idleFor < this.idleMs) {
			await this.ctx.storage.setAlarm(last + this.idleMs);
		} else if (this.starting || this.inFlight > 0) {
			await this.ctx.storage.setAlarm(Date.now() + 60_000);
		} else {
			await this.stop();
		}
	}

	private stop(): Promise<void> {
		this.stopping ??= this.stopNow().finally(() => {
			this.stopping = undefined;
		});
		return this.stopping;
	}

	private async stopNow(): Promise<void> {
		const container = this.container;
		if (!container.running) return;
		this.ready = false;
		this.observeExit();
		const exited = this.monitoring;
		this.streams.end();
		container.signal(SIGTERM);
		const timedOut = await Promise.race([
			exited?.then(() => false),
			scheduler.wait(STOP_GRACE_MS).then(() => true),
		]);
		if (timedOut && container.running) {
			console.error("container ignored SIGTERM; destroying it");
			await container.destroy("stop grace period exceeded");
		}
	}
}

function unavailable(): Response {
	return new Response("Twenty is asleep or starting. Try again shortly.", {
		status: 503,
		headers: { "Retry-After": "20", "Cache-Control": "no-store" },
	});
}

// Constant-time comparison, so the ops token cannot be guessed byte by byte.
async function sameSecret(a: string, b: string): Promise<boolean> {
	const enc = new TextEncoder();
	const [x, y] = await Promise.all([
		crypto.subtle.digest("SHA-256", enc.encode(a)),
		crypto.subtle.digest("SHA-256", enc.encode(b)),
	]);
	return crypto.subtle.timingSafeEqual(x, y);
}

// Operator endpoints; see README.
async function ops(request: Request, env: Env, action: string): Promise<Response> {
	const header = request.headers.get("Authorization");
	const token = header?.startsWith("Bearer ") ? header.slice(7) : null;
	if (!env.OPS_TOKEN || !token || !(await sameSecret(token, env.OPS_TOKEN))) {
		return new Response("Not found", { status: 404 });
	}
	const crm = env.CRM.getByName("crm");
	if (action === "status" && request.method === "GET") return Response.json(await crm.status());
	if (action === "backup" && request.method === "POST") return Response.json({ result: await crm.daily() });
	if (action === "sleep" && request.method === "POST") {
		await crm.sleep();
		return Response.json(await crm.status());
	}
	return new Response("Not found", { status: 404 });
}

export default {
	async fetch(request, env): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname.startsWith("/__ops/")) return ops(request, env, url.pathname.slice("/__ops/".length));

		const answer = answerPublic(request, url);
		if (answer) return answer;

		const forwarded = new Request(request);
		// Twenty trusts these; never let a client set them.
		forwarded.headers.set("X-Forwarded-For", request.headers.get("CF-Connecting-IP") ?? "0.0.0.0");
		forwarded.headers.set("X-Forwarded-Proto", url.protocol.slice(0, -1));
		forwarded.headers.set("X-Forwarded-Host", url.host);
		return env.CRM.getByName("crm").fetch(forwarded);
	},

	async scheduled(_controller, env, ctx): Promise<void> {
		ctx.waitUntil(
			env.CRM.getByName("crm")
				.daily()
				.then((result) => console.log(result)),
		);
	},
} satisfies ExportedHandler<Env>;
