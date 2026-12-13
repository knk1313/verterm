// Development server for the component canvas (npm run canvas).
//
// Serves canvas/index.html (Bun bundles its script and stylesheets) and stands
// in for the app's backend under /api: the components' reads get sample data,
// and every write is refused. Nothing here reaches the real verTerm server, the
// file system or any account.

import page from "./index.html";
import { sampleUsage } from "./fixtures";

const PORT = Number(process.env.CANVAS_PORT ?? 4174);

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

/** The part of the app's API the previewed components call (see src/mainview/api.ts). */
function mockApi(request: Request): Response {
	const { pathname } = new URL(request.url);
	// The notification panel asks for an OS notification for each unread notice: taken, and dropped.
	if (pathname === "/api/notify" && request.method === "POST") return json({ ok: true });
	if (request.method !== "GET") return json({ error: "キャンバスでは書き込みません" }, 403);
	if (pathname === "/api/usage") return json(sampleUsage(Date.now()));
	return json({ error: `キャンバスには ${pathname} がありません` }, 404);
}

const server = Bun.serve({
	hostname: "127.0.0.1",
	port: PORT,
	development: true,
	routes: {
		"/": page,
		"/api/*": mockApi,
	},
	fetch: () => new Response("Not found", { status: 404 }),
});

console.log(`部品のキャンバス: ${server.url}`);
