// An open Twenty tab talks to the server even when nobody touches it: presence
// heartbeats every 30 s, and one endless event stream it reconnects forever.
// None of that may wake the container or keep it awake, so the Durable Object
// recognises it and, while the container sleeps, answers it itself.

export type Background = { kind: "stream" } | { kind: "reply"; data: Record<string, unknown> };

// Operation name -> what Twenty would answer when nobody else is online.
const REPLIES: Record<string, Record<string, unknown>> = {
	UpdateTabPresence: { updateTabPresence: true },
	GetOnlineWorkspaceMemberIds: { onlineWorkspaceMemberIds: [] },
	AddQueryToEventStream: { addQueryToEventStream: true },
	RemoveQueryFromEventStream: { removeQueryFromEventStream: true },
};

const MAX_BODY = 64 * 1024;

// Reads a clone of the body, so the request can still be forwarded.
export async function classify(request: Request, url: URL): Promise<Background | null> {
	if (request.method !== "POST" || url.pathname !== "/metadata") return null;
	if (request.headers.get("Accept")?.includes("text/event-stream")) return { kind: "stream" };
	const length = Number(request.headers.get("Content-Length"));
	if (!length || length > MAX_BODY || !request.headers.get("Content-Type")?.includes("json")) return null;
	try {
		const body = (await request.clone().json()) as { operationName?: unknown };
		const data = typeof body?.operationName === "string" && REPLIES[body.operationName];
		return data ? { kind: "reply", data } : null;
	} catch {
		return null;
	}
}

const encoder = new TextEncoder();
const PING = encoder.encode(":\n\n");
// graphql-sse's "finished" event. Twenty's client reacts by opening a new stream at once.
const COMPLETE = encoder.encode("event: complete\ndata: \n\n");
const PING_MS = 25_000;

const SSE_HEADERS = {
	"Content-Type": "text/event-stream; charset=utf-8",
	"Cache-Control": "no-cache, no-transform",
};

// Event streams held for open tabs. `end()` tells every tab to reconnect:
// called when the container starts (tabs move to the real stream) and when it
// stops (tabs move to a parked one).
export class Streams {
	private open = new Set<() => void>();

	get size(): number {
		return this.open.size;
	}

	end(): void {
		for (const finish of [...this.open]) finish();
	}

	// A stream that says nothing until the container is back.
	park(): Response {
		return this.build(() => () => {});
	}

	// Pass the container's stream through, but always end it cleanly.
	relay(upstream: Response): Response {
		if (!upstream.ok || !upstream.body) return upstream;
		const reader = upstream.body.getReader();
		return this.build((send, finish) => {
			void (async () => {
				try {
					for (;;) {
						const { done, value } = await reader.read();
						if (done) break;
						send(value);
					}
				} catch {}
				finish();
			})();
			return () => void reader.cancel().catch(() => {});
		}, upstream.headers);
	}

	private build(
		source: (send: (chunk: Uint8Array) => void, finish: () => void) => () => void,
		headers?: Headers,
	): Response {
		let close = (_tellClient: boolean) => {};
		const body = new ReadableStream<Uint8Array>({
			start: (controller) => {
				let closed = false;
				const finish = () => close(true);
				const send = (chunk: Uint8Array) => {
					if (!closed) controller.enqueue(chunk);
				};
				const ping = setInterval(() => send(PING), PING_MS);
				let stopSource = () => {};
				close = (tellClient) => {
					if (closed) return;
					if (tellClient) send(COMPLETE);
					closed = true;
					clearInterval(ping);
					this.open.delete(finish);
					stopSource();
					if (tellClient) controller.close();
				};
				this.open.add(finish);
				send(PING);
				stopSource = source(send, finish);
			},
			cancel: () => close(false),
		});
		const merged = new Headers(headers);
		for (const [name, value] of Object.entries(SSE_HEADERS)) merged.set(name, value);
		merged.delete("Content-Length");
		return new Response(body, { headers: merged });
	}
}
