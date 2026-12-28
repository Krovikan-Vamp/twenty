// Local development only. `wrangler dev --enable-containers=false` gives the
// Durable Object no container; with DEV_UPSTREAM set, this stands in for it and
// forwards to a Twenty you run yourself (for example with Docker).
// "Stopping" it only flips a flag, so start/stop logic can be exercised.
export function devContainer(upstream: string): Container {
	let running = false;
	let exit: (() => void) | undefined;
	const fake = {
		images: {},
		get running() {
			return running;
		},
		start() {
			running = true;
		},
		monitor() {
			return new Promise<void>((resolve) => {
				exit = resolve;
			});
		},
		signal() {
			running = false;
			exit?.();
		},
		async destroy() {
			running = false;
			exit?.();
		},
		async setInactivityTimeout() {},
		getTcpPort() {
			return {
				fetch(input: RequestInfo | URL, init?: RequestInit) {
					const request = new Request(input, init);
					const url = new URL(request.url);
					const target = new URL(upstream);
					url.protocol = target.protocol;
					url.host = target.host;
					return fetch(new Request(url, request));
				},
			};
		},
		async exec() {
			throw new Error("exec is not available with DEV_UPSTREAM");
		},
	};
	return fake as unknown as Container;
}
