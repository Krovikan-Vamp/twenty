// The only paths Cloudflare Access leaves open, so that MCP clients can reach
// Twenty's own OAuth (see README, MCP). Anyone can call them, so none may wake
// the container, or keep it awake, without good reason.

export const DISCOVERY_PATHS = [
	"/.well-known/oauth-authorization-server",
	"/.well-known/oauth-protected-resource",
	"/.well-known/oauth-protected-resource/mcp",
];
const MCP_PATH = "/mcp";
const POST_ONLY = [MCP_PATH, "/oauth/register", "/oauth/token"];

export const isDiscovery = (path: string): boolean => DISCOVERY_PATHS.includes(path);
export const isPublic = (path: string): boolean => POST_ONLY.includes(path) || isDiscovery(path);

const CORS = {
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Expose-Headers": "WWW-Authenticate",
};

export function discoveryResponse(body: string): Response {
	return new Response(body, { headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } });
}

// Access ignores case, repeated slashes and percent-encoding when it matches a path.
function asAccessSeesIt(path: string): string {
	try {
		path = decodeURIComponent(path);
	} catch {}
	return path.toLowerCase().replace(/\/{2,}/g, "/");
}

// Answers what needs no container; null means the request may go on to it.
export function answerPublic(request: Request, url: URL): Response | null {
	if (!isPublic(url.pathname)) {
		return isPublic(asAccessSeesIt(url.pathname)) ? new Response("Not found", { status: 404 }) : null;
	}
	const allowed = isDiscovery(url.pathname) ? "GET" : "POST";
	if (request.method === "OPTIONS") {
		return new Response(null, {
			status: 204,
			headers: {
				...CORS,
				"Access-Control-Allow-Methods": allowed,
				"Access-Control-Allow-Headers": request.headers.get("Access-Control-Request-Headers") ?? "*",
				"Access-Control-Max-Age": "86400",
			},
		});
	}
	if (request.method !== allowed) return new Response(null, { status: 405, headers: { ...CORS, Allow: allowed } });
	if (url.pathname === MCP_PATH && !hasCurrentToken(request)) {
		// The same answer as Twenty's McpAuthGuard. Clients start signing in from this header.
		const metadata = `${url.origin}/.well-known/oauth-protected-resource/mcp`;
		return Response.json(
			{ statusCode: 401, error: "Unauthorized", messages: ["Unauthorized"] },
			{
				status: 401,
				headers: { ...CORS, "WWW-Authenticate": `Bearer resource_metadata="${metadata}", scope="api profile"` },
			},
		);
	}
	return null;
}

// Only filters out callers that cannot succeed. Twenty checks the signature.
function hasCurrentToken(request: Request): boolean {
	const payload = /^Bearer [\w-]+\.([\w-]+)\.[\w-]+$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
	if (!payload) return false;
	try {
		const { exp } = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))) as { exp?: unknown };
		return exp === undefined || (typeof exp === "number" && exp * 1000 > Date.now());
	} catch {
		return false;
	}
}
