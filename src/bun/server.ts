// Local backend for the view: static UI, file access, and terminal sockets.
//
// The UI is served over http://127.0.0.1:<random port> instead of Electrobun's
// views:// scheme + RPC so that exactly the same code path runs in WKWebView
// (macOS) and WebView2 (Windows), and binary payloads (PDFs, images, PTY
// output) travel as plain HTTP / WebSocket frames.
//
// Access control: the server only listens on loopback, every /api and /ws
// request must carry the per-launch random token, and the Host header must be
// the loopback address (blocks DNS-rebinding from a browser on this machine).

import { bundleIcon, dockIconRequested } from "./dock-icon";
import { appendFile, mkdir, mkdtemp, readdir, realpath, rm, stat, writeFile as writeFileExclusive } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve, sep } from "node:path";
import type {
	ClientBootstrap,
	FileStat,
	FsOperation,
	VertermConfig,
	RestoredSession,
	SessionState,
	SmokeReport,
	LayoutState,
} from "../shared/config";
import { applyFsOperation, type FsHost, listFiles, searchFiles, writeFile } from "./files";
import { gitCommitDiff, gitCommitFiles, gitDiff, gitLog, gitStatus, pullRequest } from "./git";
import { expectedBackend } from "./pty";
import { folderLayoutStore } from "./folder-layout";
import { RootRegistry } from "./roots";
import { buildTex, texTarget } from "./tex";
import { removeLeftovers } from "./verterm-home";
import { addClaudeHooks, installAgentHook, claudeHooksRegistered, codexHooksRegistered, enableClaudeHooks, enableCodexHooks, enableOpencodePlugin, hooksRegisteredIn, opencodePluginRegistered } from "./agent-hooks";
import { codexHome, parseToml } from "./codex-config";
import { parseAntigravityUsage } from "./usage/antigravity";
import { codex } from "./usage/codex";
import { growingLogs } from "./usage/logs";
import { isDirectory } from "./settings";
import { enableClaudeLimits, usageReport } from "./usage";
import { addStatusLine, statusLineRegisteredIn } from "./usage/claude";
import { readBeat, type PageBeat } from "../shared/watchdog";
import { capScrollback, isScrollbackId, scrollbackEnabled, tidyScrollback, type ScrollbackStore } from "./scrollback";
import { terminalSocketData, terminalSocketHandler, type TerminalSocketData } from "./terminals";
import type { PetMirror } from "./pets";
import type { ControlHub } from "./control";
import { PANE_ID } from "../shared/control";

export interface ServerOptions {
	config: VertermConfig;
	defaults: VertermConfig;
	/** Why the user's config file was not (fully) used at launch, or null. */
	configError: string | null;
	/** Take over settings edited in the app (updates `config` in place). */
	updateConfig: (edited: unknown) => void;
	root: string;
	viewsDir: string;
	token: string;
	smoke: boolean;
	/** Show fixed sample data instead of the user's own (smoke runs, screenshots). */
	demo: boolean;
	/** Smoke runs: a made-up home folder, where the real hook script is run (HOME=<it>). Null otherwise. */
	smokeHome: string | null;
	/** The desktop pet's state files (see pets.ts); smoke runs: in smokeHome. */
	pets: PetMirror;
	pickFolder: () => Promise<string | null>;
	openExternal: (url: string) => void;
	notify: (title: string, body: string) => void;
	fs: FsHost;
	onSmokeReport: (report: SmokeReport) => void;
	/** Save a screenshot of the window as <name>.png for a person or agent to look at (smoke runs, macOS). */
	onSmokeSnapshot: (name: string) => string | null;
	/** The native window's outer size (smoke runs: set resizes it as a user would). */
	windowSize: { get: () => { width: number; height: number }; set: (width: number, height: number) => void };
	/** Previous session to offer to the view, or null (first run, smoke run, explicit workspace). */
	loadSession: () => SessionState | null;
	saveSession: (session: SessionState) => void;
	/** Titles of the tabs with unsaved edits (checked before quitting). */
	setUnsaved: (titles: string[]) => void;
	/** The page's heartbeat (src/bun/watchdog.ts). */
	onHeartbeat: (beat: PageBeat) => void;
	/** The native window's title, which other apps read through the accessibility API (the view keeps it on the focused terminal's folder). */
	windowTitle: { get: () => string; set: (title: string) => void };
	/** The panes and tabs last used in a folder, and the hook that records them. */
	projectLayout: (path: string) => LayoutState | null;
	saveProjects: (workspaces: SessionState["workspaces"]) => void;
	/** Terminal text kept between launches (used only while session.restoreScrollback is on). */
	scrollback: ScrollbackStore;
	/** The `verterm` command's door (src/bun/control.ts), and the folder that holds the command. */
	control: ControlHub;
	cliDir: string;
}

const json = (value: unknown, status = 200) =>
	new Response(JSON.stringify(value), {
		status,
		headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
	});

const fail = (status: number, message: string) => json({ error: message }, status);

/**
 * A request's JSON body as an object whose fields are still to be checked.
 * Anything else (not JSON, null, a list, a bare value) reads as an empty
 * object, so a route answers it as it answers a missing field.
 */
async function jsonBody(request: Request): Promise<Record<string, unknown>> {
	return (await jsonObject(request)) ?? {};
}

/** The same, but null for a body that is not a JSON object: for routes every field of which may be left out. */
async function jsonObject(request: Request): Promise<Record<string, unknown> | null> {
	const body: unknown = await request.json().catch(() => null);
	return body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
}

const STATIC_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".wasm": "application/wasm",
	".json": "application/json",
	".svg": "image/svg+xml",
};

// The app's own page: scripts only from the app itself (no inline handlers,
// no javascript: URLs), so a hole in the Markdown sanitizer cannot run code
// with access to the API. Styles are inline in many libraries; images and the
// built-in browser's fallback frame may come from anywhere.
const PAGE_CSP = [
	"default-src 'self'",
	"script-src 'self' 'wasm-unsafe-eval'",
	"style-src 'self' 'unsafe-inline'",
	"img-src 'self' data: blob: http: https:",
	"font-src 'self' data:",
	"connect-src 'self' data: blob: ws://127.0.0.1:* ws://localhost:* http://127.0.0.1:* http://localhost:*",
	"worker-src 'self' blob:",
	"frame-src http: https:",
	"object-src 'none'",
	"base-uri 'none'",
	"form-action 'none'",
].join("; ");

async function serveStatic(viewsDir: string, pathname: string): Promise<Response> {
	const base = resolve(viewsDir);
	let name: string;
	try {
		name = pathname === "/" ? "index.html" : decodeURIComponent(pathname.slice(1));
	} catch {
		return fail(400, "bad path"); // a stray "%" (e.g. a relative image in a Markdown preview)
	}
	const target = resolve(base, name);
	if (!target.startsWith(base + sep)) return fail(403, "forbidden");
	const file = Bun.file(target);
	if (!(await file.exists())) return fail(404, "not found");
	const type = STATIC_TYPES[extname(target).toLowerCase()];
	return new Response(file, {
		headers: {
			...(type ? { "content-type": type } : {}),
			"cache-control": "no-store",
			// The page's URL carries the API token: never send it along as a referrer.
			"referrer-policy": "no-referrer",
			...(target.endsWith(".html") ? { "content-security-policy": PAGE_CSP } : {}),
		},
	});
}

export function startServer(options: ServerOptions) {
	const { config } = options;
	// Ask the login shell for $CODEX_HOME now (once, cached), so the settings'
	// hook buttons need not wait for it. Never in a smoke or demo run.
	if (!options.smoke && !options.demo) void codexHome().catch(() => {});
	const roots = new RootRegistry();
	const firstRoot = roots.add(options.root);
	// Each folder's own layout and commands (smoke runs: the user's own files and approvals stay in memory).
	const folderLayouts = folderLayoutStore(options.smoke);

	const bootstrap = (): ClientBootstrap => ({
		config,
		defaults: options.defaults,
		configError: options.configError,
		root: roots.info(firstRoot)!,
		platform: process.platform,
		ptyBackend: expectedBackend(),
		smoke: options.smoke,
	});

	/** JSON API. `query` is the URL's search params; returns null for unknown routes. */
	const handleApi = async (pathname: string, query: URLSearchParams, request: Request): Promise<Response | null> => {
		const isPost = request.method === "POST";
		const rootId = query.get("root");
		const relative = query.get("path") ?? "";

		switch (pathname) {
			case "/api/config":
				if (request.method === "PUT") {
					// The whole configuration, as the settings window holds it. Anything else is refused:
					// what the body leaves out goes back to its default, so "null" would reset every setting.
					const edited: unknown = await request.json().catch(() => null);
					if (edited === null || typeof edited !== "object" || Array.isArray(edited)) return fail(400, "bad config");
					options.updateConfig(edited);
					return json({ config });
				}
				return json(bootstrap());

			case "/api/root": {
				const info = roots.info(rootId ?? "");
				return info ? json(info) : fail(404, "unknown root");
			}

			case "/api/tree": {
				const entries = await roots.list(rootId, relative, config.explorer);
				return entries ? json(entries) : fail(404, "no such directory");
			}

			case "/api/stat": {
				const target = roots.resolve(rootId, relative);
				if (!target) return fail(404, "not found");
				const info = await stat(target);
				return json({ size: info.size, mtimeMs: info.mtimeMs } satisfies FileStat);
			}

			case "/api/file": {
				if (request.method === "PUT") {
					const target = roots.resolveNew(rootId, relative);
					if (!target) return fail(404, "この場所には保存できません");
					// A new file (files dropped into the tree): never over one that is there ("wx" fails if it exists).
					if (query.get("create") === "1") {
						try {
							await writeFileExclusive(target, new Uint8Array(await request.arrayBuffer()), { flag: "wx" });
						} catch (error) {
							if ((error as NodeJS.ErrnoException).code === "EEXIST") return fail(409, "同じ名前のファイルがあります");
							return fail(500, error instanceof Error ? error.message : String(error));
						}
						return json({ mtimeMs: (await stat(target)).mtimeMs });
					}
					const expected = query.get("mtime");
					const written = await writeFile(target, await request.arrayBuffer(), expected ? Number(expected) : null);
					return written.ok ? json(written) : fail(409, "ディスク上のファイルが変更されています");
				}
				const target = roots.resolve(rootId, relative);
				if (!target) return fail(404, "not found");
				if (!(await stat(target)).isFile()) return fail(400, "not a file");
				return new Response(Bun.file(target), {
					headers: {
						"cache-control": "no-store",
						"x-content-type-options": "nosniff",
						// Workspace files are untrusted: never let one run as a page
						// in this origin (where it could read the token).
						"content-security-policy": "sandbox; default-src 'none'",
					},
				});
			}

			case "/api/files": {
				const root = roots.path(rootId);
				return root ? json(await listFiles(root, config.explorer)) : fail(404, "unknown root");
			}

			case "/api/search": {
				const root = roots.path(rootId);
				if (!root) return fail(404, "unknown root");
				const options = {
					query: query.get("q") ?? "",
					caseSensitive: query.get("case") === "1",
					regex: query.get("regex") === "1",
				};
				if (!options.query) return json({ files: [], matchCount: 0, truncated: false });
				try {
					return json(await searchFiles(root, options, config.explorer));
				} catch (error) {
					if (error instanceof SyntaxError) return fail(400, `正規表現が正しくありません: ${error.message}`);
					throw error;
				}
			}

			case "/api/fs": {
				if (!isPost) return fail(405, "method not allowed");
				try {
					await applyFsOperation(roots, rootId, (await request.json()) as FsOperation, options.fs);
					return json({ ok: true });
				} catch (error) {
					return fail(400, error instanceof Error ? error.message : String(error));
				}
			}

			case "/api/git/status": {
				const root = roots.path(rootId);
				return root ? json(await gitStatus(root)) : fail(404, "unknown root");
			}

			case "/api/git/diff": {
				const root = roots.path(rootId);
				if (!root || !relative) return fail(404, "not found");
				return json({ diff: await gitDiff(root, relative) });
			}

			case "/api/git/log": {
				const root = roots.path(rootId);
				if (!root) return fail(404, "unknown root");
				const limit = Number(query.get("limit") ?? 50);
				const skip = Number(query.get("skip") ?? 0);
				return json(await gitLog(root, limit, skip));
			}

			case "/api/git/commit-files": {
				const root = roots.path(rootId);
				const commit = query.get("commit") ?? "";
				if (!root || !commit) return fail(400, "bad request");
				return json({ files: await gitCommitFiles(root, commit) });
			}

			case "/api/git/commit-diff": {
				const root = roots.path(rootId);
				const commit = query.get("commit") ?? "";
				if (!root || !commit || !relative) return fail(404, "not found");
				return json({ diff: await gitCommitDiff(root, commit, relative) });
			}

			case "/api/git/pr": {
				const root = roots.path(rootId);
				return root ? json({ pr: await pullRequest(root) }) : fail(404, "unknown root");
			}

			case "/api/tex/target":
			case "/api/tex/build": {
				// Runs the user's own build command (from their settings) on a .tex file of an open folder.
				const building = pathname === "/api/tex/build";
				if (building && !isPost) return fail(405, "method not allowed");
				if (!config.tex.build) return fail(400, "TeX のビルドはオフです");
				const root = roots.path(rootId);
				const target = roots.resolve(rootId, relative);
				if (!root || !target) return fail(404, "not found");
				if (extname(target).toLowerCase() !== ".tex" || !(await stat(target)).isFile()) return fail(400, ".tex のファイルではありません");
				try {
					return json(building ? await buildTex(root, target, config.tex.command) : await texTarget(root, target));
				} catch (error) {
					return fail(400, error instanceof Error ? error.message : String(error));
				}
			}

			case "/api/agent-hooks": {
				// Edits the user's Claude Code / Codex / OpenCode settings: only on their click, never in a smoke run.
				// Side by side: finding Codex's and OpenCode's folders may wait for a login shell (see codexHome).
				const registered = async () => {
					if (options.demo) return { claude: false, codex: false, opencode: false };
					const [claude, codex, opencode] = await Promise.all([claudeHooksRegistered(), codexHooksRegistered(), opencodePluginRegistered()]);
					return { claude, codex, opencode };
				};
				if (!isPost) return json(await registered());
				if (options.demo) return fail(400, "見本の表示中は登録しません");
				const { agent } = await jsonBody(request);
				try {
					if (agent === "codex") await enableCodexHooks();
					else if (agent === "opencode") await enableOpencodePlugin();
					else if (agent === "claude") await enableClaudeHooks();
					else return fail(400, "bad agent");
					return json(await registered());
				} catch (error) {
					return fail(400, error instanceof Error ? error.message : String(error));
				}
			}

			case "/api/usage/claude-limits": {
				// Edits the user's Claude Code settings: only on their click, never in a smoke run.
				if (!isPost) return fail(405, "method not allowed");
				if (options.demo) return fail(400, "見本の表示中は登録しません");
				try {
					await enableClaudeLimits();
					return json({ ok: true });
				} catch (error) {
					return fail(400, error instanceof Error ? error.message : String(error));
				}
			}

			case "/api/usage":
				if (!config.usage.show) return json({ fetchedAt: Date.now(), providers: [] });
				return json(await usageReport(options.demo, query.get("refresh") === "1"));

			case "/api/notify": {
				if (!isPost) return fail(405, "method not allowed");
				const body = await jsonObject(request);
				if (!body) return fail(400, "bad notice");
				options.notify(String(body.title ?? "verTerm").slice(0, 200), String(body.body ?? "").slice(0, 500));
				return json({ ok: true });
			}

			case "/api/ime-report": {
				// A composition that ended with no key or click (#89). Only fixed
				// fields are written: never text, which is terminal input.
				if (!isPost) return fail(405, "method not allowed");
				const body = await jsonObject(request);
				if (!body) return fail(400, "bad report");
				// Milliseconds from the page, written as seconds.
				const seconds = (value: unknown, missing: string) => (typeof value === "number" && Number.isFinite(value) ? `${Math.max(0, Math.round(value / 1000))}s` : missing);
				const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0);
				const recent = Array.isArray(body.recent) ? body.recent.filter((item): item is string => typeof item === "string" && /^[a-z-]{1,20} \d{1,4}s$/.test(item)).slice(-20) : [];
				const line =
					`[ime] composition ${body.kind === "committed" ? "committed" : "dropped"} without a key: ` +
					`${count(body.length)} chars, idle ${seconds(body.idleMs, "?")}, last key/click ${body.sinceInputMs === null ? "none yet" : `${seconds(body.sinceInputMs, "?")} ago`}, ` +
					`window ${body.windowFocused === true ? "focused" : "unfocused"}, page ${body.pageVisible === true ? "visible" : "hidden"}, ` +
					`input ${body.inputFocused === true ? "focused" : "unfocused"}, browser tabs ${count(body.browserViews)}, ` +
					`recent: ${recent.join(", ") || "none"}`;
				console.warn(line);
				return json({ ok: true, line });
			}

			case "/api/pick-folder": {
				if (!isPost) return fail(405, "method not allowed");
				const picked = await options.pickFolder();
				if (!picked) return json({ root: null });
				const id = roots.add(picked);
				return json({ root: roots.info(id) });
			}

			case "/api/open-external": {
				if (!isPost) return fail(405, "method not allowed");
				const { url } = await jsonBody(request);
				if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return fail(400, "http(s) only");
				options.openExternal(url);
				return json({ ok: true });
			}

			case "/api/project-layout": {
				const root = roots.path(rootId);
				return root ? json({ layout: options.projectLayout(root) }) : fail(404, "unknown root");
			}

			case "/api/folder-layout": {
				const root = roots.path(rootId);
				return root ? json(folderLayouts.read(root)) : fail(404, "unknown root");
			}

			case "/api/folder-layout/trust": {
				if (!isPost) return fail(405, "method not allowed");
				const body = await jsonBody(request);
				const root = roots.path(typeof body.root === "string" ? body.root : null);
				if (!root || typeof body.hash !== "string") return fail(400, "bad request");
				return json({ trusted: folderLayouts.trust(root, body.hash) });
			}

			case "/api/folder-layout/save": {
				if (!isPost) return fail(405, "method not allowed");
				const body = await jsonBody(request);
				const root = roots.path(typeof body.root === "string" ? body.root : null);
				if (!root || (body.target !== "repo" && body.target !== "personal")) return fail(400, "bad request");
				try {
					folderLayouts.save(root, body.target, body.layout);
				} catch (error) {
					return fail(400, error instanceof Error ? error.message : String(error));
				}
				return json({ ok: true });
			}

			case "/api/session": {
				if (request.method === "PUT") {
					const session = (await request.json()) as SessionState;
					if (session?.version !== 1 || !Array.isArray(session.workspaces)) return fail(400, "bad session");
					options.saveSession(session);
					options.saveProjects(session.workspaces);
					return json({ ok: true });
				}
				// The session file is the user's own record of folders they had
				// open, so those folders become readable again. Missing ones are dropped.
				const saved = options.loadSession();
				if (!saved) return json({ session: null });
				const workspaces: RestoredSession["workspaces"] = [];
				// `active` counts the saved list: it moves down with the ones dropped before it.
				let active = 0;
				for (const [index, workspace] of saved.workspaces.entries()) {
					try {
						const info = roots.info(roots.add(workspace.root));
						if (!info) continue;
						if (index === saved.active) active = workspaces.length;
						workspaces.push({ root: info, layout: workspace.layout });
					} catch {
						// the folder no longer exists
					}
				}
				const session: RestoredSession = { ...saved, workspaces, active };
				return json({ session: workspaces.length > 0 ? session : null });
			}

			case "/api/scrollback": {
				// A terminal tab's text from the previous run. Tabs are named by a
				// random id (checked by the store: no path can be formed from it).
				const id = query.get("id") ?? "";
				if (!isScrollbackId(id)) return fail(400, "bad id");
				if (request.method === "DELETE") {
					options.scrollback.delete(id);
					return json({ ok: true });
				}
				// With the option off nothing is written or handed out (what was kept is deleted when it is turned off).
				const enabled = scrollbackEnabled(config);
				if (request.method === "PUT") {
					const body = await jsonBody(request);
					if (typeof body.text !== "string") return fail(400, "bad text");
					if (!enabled) return json({ saved: false });
					try {
						options.scrollback.write(id, capScrollback(body.text, config.session.scrollbackLines));
					} catch (error) {
						console.error("[verterm] could not save a terminal's text:", error);
						return fail(500, "could not save");
					}
					return json({ saved: true });
				}
				const saved = enabled ? options.scrollback.read(id) : null;
				return json(saved ?? { text: null, savedAt: null });
			}

			case "/api/control/next": {
				// The view's long poll for the `verterm` command's next request.
				return json(await options.control.next(request.signal));
			}

			case "/api/control/reply": {
				if (!isPost) return fail(405, "method not allowed");
				const body = await jsonBody(request);
				return json({ taken: options.control.reply(body.id, body.reply) });
			}

			case "/api/heartbeat": {
				if (!isPost) return fail(405, "method not allowed");
				const beat = readBeat(await request.json().catch(() => null));
				if (!beat) return fail(400, "bad beat");
				options.onHeartbeat(beat);
				return json({ ok: true });
			}

			case "/api/unsaved": {
				if (request.method !== "PUT") return fail(405, "method not allowed");
				const body = await jsonBody(request);
				if (!Array.isArray(body.titles)) return fail(400, "bad titles");
				options.setUnsaved(body.titles.slice(0, 200).map((title) => String(title).slice(0, 200)));
				return json({ ok: true });
			}

			case "/api/window-title": {
				// Reading it back is for smoke runs only, to check what other apps see.
				if (request.method === "GET" && options.smoke) return json({ title: options.windowTitle.get() });
				if (request.method !== "PUT") return fail(405, "method not allowed");
				const body = await jsonBody(request);
				if (typeof body.title !== "string") return fail(400, "bad title");
				// One line: control characters (a directory name may hold any) would garble the title.
				// Keep the end when cutting: the folder's own name and " — verTerm" are what readers use.
				options.windowTitle.set(body.title.replace(/[\u0000-\u001f\u007f]/g, " ").slice(-300));
				return json({ ok: true });
			}

			case "/api/smoke": {
				if (!isPost || !options.smoke) return fail(404, "not found");
				options.onSmokeReport((await request.json()) as SmokeReport);
				return json({ ok: true });
			}

			case "/api/smoke/opencode-plugin": {
				// The OpenCode plugin, written into a temporary folder of the run's own (never the
				// user's ~/.config/opencode), and a stand-in for OpenCode that runs it (OPENCODE_SMOKE_RUNNER).
				if (!isPost || !options.smoke) return fail(404, "not found");
				if (process.platform === "win32") return fail(400, "POSIX only");
				const dir = await mkdtemp(join(await realpath(tmpdir()).catch(() => tmpdir()), "verterm-smoke-opencode-"));
				try {
					const file = await enableOpencodePlugin(dir, false);
					await enableOpencodePlugin(dir, false); // a second time changes nothing
					const runner = join(dir, "run-plugin.mjs");
					await Bun.write(runner, OPENCODE_SMOKE_RUNNER);
					// The plugin calls ~/.verterm/agent-hook.sh, which smoke runs do not install in the
					// user's home: the runner is started with this folder as its HOME, holding the script.
					await installAgentHook(join(dir, ".verterm", "agent-hook.sh"));
					return json({ file, runner, home: dir, registered: await opencodePluginRegistered(dir), bun: process.execPath });
				} catch (error) {
					return fail(400, error instanceof Error ? error.message : String(error));
				}
			}

			case "/api/smoke/codex-hooks": {
				// Registers the hook with the made-up Codex folder scripts/smoke.mjs sets
				// up ($CODEX_HOME in a temporary folder), never with the user's ~/.codex.
				if (!isPost || !options.smoke) return fail(404, "not found");
				const home = process.env.CODEX_HOME ?? "";
				const temp = await realpath(tmpdir()).catch(() => tmpdir());
				const real = await realpath(home).catch(() => "");
				if (!real.startsWith(temp + sep) || home.includes("'")) {
					return fail(400, "CODEX_HOME is not a temporary folder");
				}
				// `fresh`: a Codex folder that does not exist yet (no config.toml, no hooks.json).
				const { fresh } = (await request.json().catch(() => ({}))) as { fresh?: unknown };
				const folder = fresh === true ? join(home, "fresh", "codex") : home;
				const hookPath = join(folder, "agent-hook.sh");
				const target = { home: folder, hookPath, hookCommand: `'${hookPath}'` };
				try {
					const written = [await enableCodexHooks(target), await enableCodexHooks(target)];
					const config = await Bun.file(join(folder, "config.toml")).text();
					return json({
						written,
						registered: await codexHooksRegistered(target),
						config,
						notify: parseToml(config)?.notify,
						hooks: JSON.parse(await Bun.file(join(folder, "hooks.json")).text()),
					});
				} catch (error) {
					return fail(400, error instanceof Error ? error.message : String(error));
				}
			}

			case "/api/smoke/stale-registrations": {
				// Claude Code's settings that run copies of the scripts left elsewhere by an
				// earlier install, in memory only: nothing is read from or written to ~/.claude.
				if (!isPost || !options.smoke) return fail(404, "not found");
				const stale = (state: string) => ({ hooks: [{ type: "command", command: `~/.old/agent-hook.sh claude ${state}` }] });
				const hooks = {
					hooks: { UserPromptSubmit: [stale("running")], Stop: [{ hooks: [{ type: "command", command: "echo user-hook" }, stale("done").hooks[0]] }] },
				};
				const hooksBefore = hooksRegisteredIn(hooks);
				addClaudeHooks(hooks);
				const statusLine = { statusLine: { type: "command", command: "~/.old/claude-statusline.sh ~/.claude/my-line.sh" } };
				const statusBefore = statusLineRegisteredIn(statusLine);
				addStatusLine(statusLine);
				return json({ hooksBefore, hooksAfter: hooksRegisteredIn(hooks), hooks, statusBefore, statusAfter: statusLineRegisteredIn(statusLine), statusLine });
			}

			case "/api/smoke/scrollback": {
				// The smoke run's own scratch folder: its permissions, and the tidy-up done at launch.
				if (!isPost || !options.smoke) return fail(404, "not found");
				const { tidy } = (await request.json()) as { tidy?: SessionState };
				if (tidy) tidyScrollback(options.scrollback, config, tidy);
				return json(options.scrollback.inspect());
			}

			case "/api/smoke/codex-usage": {
				// Codex's usage read from a session log as the desktop app writes it, in the smoke run's
				// made-up Codex folder (scripts/smoke.mjs sets CODEX_HOME); removed afterwards.
				if (!isPost || !options.smoke) return fail(404, "not found");
				// Only in the scratch Codex folder: never written into (and removed from) the user's own.
				const home = process.env.CODEX_HOME;
				if (!home || !resolve(home).startsWith(resolve(tmpdir()) + sep)) return fail(400, "CODEX_HOME is not a scratch folder");
				const folder = join(home, "sessions", "smoke");
				const log = join(folder, "rollout-smoke.jsonl");
				const at = "2026-11-30T05:50:40.379Z";
				const lines = [
					{ timestamp: "2026-11-30T05:44:03.000Z", type: "session_meta", payload: { id: "smoke", originator: "codex_work_desktop", cwd: "/smoke" } },
					{ timestamp: at, type: "event_msg", payload: { type: "token_count", rate_limits: { primary: { used_percent: 1, window_minutes: 43200, resets_at: Math.floor(Date.now() / 1000) + 86400 }, plan_type: "free" } } },
				];
				await mkdir(folder, { recursive: true });
				await Bun.write(log, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
				try {
					return json({ provider: await codex(Date.now()), at: Date.parse(at) });
				} finally {
					await rm(folder, { recursive: true, force: true });
				}
			}

			case "/api/smoke/antigravity-usage": {
				if (!isPost || !options.smoke) return fail(404, "not found");
				const now = Date.now();
				const sample = JSON.stringify({
					status: "SUCCESS",
					command: {
						name: "usage",
						data: {
							groups: [
								{
									name: "Gemini Models",
									buckets: [
										{ id: "gemini-weekly", window: "weekly", remaining_fraction: 0.96, reset_time: new Date(now + 86_400_000 * 6).toISOString() },
										{ id: "gemini-5h", window: "5h", remaining_fraction: 0.86, reset_time: new Date(now + 3_600_000 * 4).toISOString() },
									],
								},
								{
									name: "Claude and GPT models",
									buckets: [{ id: "3p-5h", window: "5h", remaining_fraction: 0.9 }],
								},
							],
						},
					},
				});
				return json({ provider: parseAntigravityUsage(sample, now) });
			}

			case "/api/smoke/growing-log": {
				// How a growing session log is read (src/bun/usage/logs.ts): only what was
				// added, a half-written line once it is whole, and from the start once the
				// file is rewritten shorter. In a scratch folder, removed afterwards.
				if (!isPost || !options.smoke) return fail(404, "not found");
				const folder = await mkdtemp(join(tmpdir(), "verterm-smoke-log-"));
				const path = join(folder, "session.jsonl");
				const line = (n: number) => `${JSON.stringify({ usage: n, text: "あ".repeat(50) })}\n`;
				const logs = growingLogs('"usage"', (value) => (typeof value.usage === "number" ? value.usage : null));
				const read = async () => {
					const found = [...(await logs.read({ path, size: (await stat(path)).size }))];
					return { found, bytesRead: logs.bytesRead(), opens: logs.opens(), size: (await stat(path)).size };
				};
				try {
					await Bun.write(path, line(1) + line(2) + line(3).slice(0, 20));
					const first = await read();
					await appendFile(path, line(3).slice(20) + line(4));
					const grown = await read();
					const unchanged = await read();
					await Bun.write(path, line(9));
					const rewritten = await read();
					return json({ first, grown, unchanged, rewritten });
				} finally {
					await rm(folder, { recursive: true, force: true });
				}
			}

			case "/api/smoke/agent-hook": {
				// verTerm's real hook script in the smoke run's made-up home, next to what an earlier
				// version left there (src/bun/verterm-home.ts): the prompt hook's folder, turned on, the
				// status line's per-session copies and the task queue judge's folder. `left` is what
				// launch's tidy-up leaves of them.
				if (!isPost || !options.smoke || !options.smokeHome) return fail(404, "not found");
				const home = options.smokeHome;
				const dir = join(home, ".verterm");
				const script = join(dir, "agent-hook.sh");
				await installAgentHook(script);
				const { tidy } = (await request.json().catch(() => ({}))) as { tidy?: unknown };
				if (tidy === true) {
					await mkdir(join(dir, "prompt-judge"), { recursive: true });
					await Bun.write(join(dir, "prompt-judge", "on"), "");
					await mkdir(join(dir, "claude-status"), { recursive: true });
					await Bun.write(join(dir, "claude-status", "smoke-session.json"), "{}");
					await Bun.write(join(dir, "claude-status.json"), "{}");
					await mkdir(join(dir, "judge"), { recursive: true });
					await removeLeftovers(dir);
				} else {
					// Left in place, as by an earlier version: the hook must not wait on it.
					await mkdir(join(dir, "prompt-judge"), { recursive: true });
					await Bun.write(join(dir, "prompt-judge", "on"), "");
				}
				return json({ home, script, left: (await readdir(dir)).sort() });
			}

			case "/api/smoke/pets": {
				// The desktop pet's state files verTerm wrote, in the smoke run's made-up home (see pets.ts).
				if (!isPost || !options.smoke || !options.smokeHome) return fail(404, "not found");
				const dir = join(options.smokeHome, "claude-pets", "sessions");
				const files: Record<string, unknown> = {};
				for (const name of (await readdir(dir)).sort()) {
					if (name.endsWith(".json") && !name.startsWith(".")) files[name] = JSON.parse(await Bun.file(join(dir, name)).text());
				}
				return json({ files });
			}

			case "/api/smoke/folder-layout": {
				// A scratch folder in the smoke workspace (samples/smoke-layout), with `text` as its
				// .verterm/layout.json (none when null), opened as a root; `remove` deletes it;
				// `notFolder` makes .verterm a plain file.
				if (!isPost || !options.smoke) return fail(404, "not found");
				const { text, remove, notFolder } = (await request.json().catch(() => ({}))) as { text?: unknown; remove?: unknown; notFolder?: unknown };
				const folder = join(options.root, "smoke-layout");
				if (remove === true) {
					// Windows keeps the folder busy while a closed terminal's shell is still on its way out.
					for (let attempt = 0; ; attempt++) {
						try {
							await rm(folder, { recursive: true, force: true });
							break;
						} catch (error) {
							if (attempt >= 40 || (error as NodeJS.ErrnoException).code !== "EBUSY") throw error;
							await Bun.sleep(250);
						}
					}
					return json({ ok: true });
				}
				if (notFolder === true) {
					// .verterm as a plain file: its layout.json is there to look for but cannot be read.
					await rm(join(folder, ".verterm"), { recursive: true, force: true });
					await Bun.write(join(folder, ".verterm"), "not a folder");
					return json({ root: roots.info(roots.add(folder)) });
				}
				await mkdir(join(folder, ".verterm"), { recursive: true });
				await mkdir(join(folder, "sub"), { recursive: true });
				if (typeof text === "string") await Bun.write(join(folder, ".verterm", "layout.json"), text);
				else await rm(join(folder, ".verterm", "layout.json"), { force: true });
				return json({ root: roots.info(roots.add(folder)) });
			}

			case "/api/smoke/info-plist": {
				// The running app's Info.plist (macOS): the usage descriptions scripts/mac-info-plist.mjs adds,
				// and whether launching read the bundle's icon and asked for it in the Dock (src/bun/dock-icon.ts).
				if (!options.smoke) return fail(404, "not found");
				if (process.platform !== "darwin") return json({ microphone: null, dockIcon: false });
				const plist = resolve(dirname(process.execPath), "..", "Info.plist");
				const result = Bun.spawnSync(["/usr/bin/plutil", "-extract", "NSMicrophoneUsageDescription", "raw", "-o", "-", plist]);
				return json({ microphone: result.exitCode === 0 ? result.stdout.toString().trim() : null, plist, dockIcon: dockIconRequested(), icon: bundleIcon() });
			}

			case "/api/smoke/snapshot": {
				if (!isPost || !options.smoke) return fail(404, "not found");
				const { name } = (await request.json()) as { name?: unknown };
				if (typeof name !== "string" || !/^[a-z0-9-]{1,40}$/.test(name)) return fail(400, "bad name");
				return json({ path: options.onSmokeSnapshot(name) });
			}

			case "/api/smoke/window-size": {
				if (!options.smoke) return fail(404, "not found");
				if (isPost) {
					const { width, height } = (await request.json()) as { width?: unknown; height?: unknown };
					const valid = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 200 && value <= 4000;
					if (!valid(width) || !valid(height)) return fail(400, "bad size");
					options.windowSize.set(width, height);
				}
				return json(options.windowSize.get());
			}
		}
		return null;
	};

	// The port the `verterm` command calls, known once the server listens (shells start after that).
	let controlPort = 0;
	const server = Bun.serve<TerminalSocketData>({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request, srv) {
			const url = new URL(request.url);
			const host = request.headers.get("host") ?? "";
			if (host !== `127.0.0.1:${srv.port}` && host !== `localhost:${srv.port}`) {
				return fail(403, "bad host");
			}
			const { pathname, searchParams } = url;
			// The `verterm` command: its own key, never the page's token (src/bun/control.ts).
			if (pathname === "/control") return options.control.handle(request);
			const guarded = pathname.startsWith("/api/") || pathname.startsWith("/ws/");
			if (!guarded) {
				if (request.method !== "GET") return fail(405, "method not allowed");
				return serveStatic(options.viewsDir, pathname);
			}
			if (searchParams.get("t") !== options.token) return fail(401, "bad token");
			// Even with the token, only the app's own page may call: a web page
			// that learned it (or guessed the port) is another origin.
			const origin = request.headers.get("origin");
			if (origin !== null && origin !== `http://127.0.0.1:${srv.port}` && origin !== `http://localhost:${srv.port}`) {
				return fail(403, "bad origin");
			}

			if (pathname === "/ws/pty") {
				// A restored terminal asks for the directory it was in. Any existing
				// directory is fine: it is the user's own shell.
				const wanted = searchParams.get("cwd");
				const cwd =
					(wanted && isDirectory(wanted) ? wanted : null) ??
					roots.resolve(searchParams.get("root"), "") ??
					roots.path(firstRoot)!;
				const pane = searchParams.get("pane");
				const data = terminalSocketData(cwd, searchParams.get("cols"), searchParams.get("rows"), pane && PANE_ID.test(pane) ? pane : null);
				return srv.upgrade(request, { data }) ? undefined : fail(400, "websocket upgrade failed");
			}

			try {
				return (await handleApi(pathname, searchParams, request)) ?? fail(404, "not found");
			} catch (error) {
				console.error("[verterm] request failed:", pathname, error);
				return fail(500, error instanceof Error ? error.message : String(error));
			}
		},
		websocket: terminalSocketHandler(config, roots, options.smoke, (pane, env) => {
			const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
			const delimiter = process.platform === "win32" ? ";" : ":";
			return {
				VERTERM_CONTROL: `http://127.0.0.1:${controlPort}/control`,
				VERTERM_CONTROL_KEY: options.control.key,
				VERTERM_BUN: process.execPath,
				...(pane ? { VERTERM_PANE_ID: pane } : {}),
				[pathKey]: env[pathKey] ? `${options.cliDir}${delimiter}${env[pathKey]}` : options.cliDir,
			};
		}, options.pets),
	});

	controlPort = server.port ?? 0;
	return {
		port: server.port,
		url: `http://127.0.0.1:${server.port}/?t=${options.token}`,
		stop: () => server.stop(true),
	};
}

/**
 * Smoke runs only: what OpenCode does with verTerm's plugin (src/bun/agent-hooks.ts),
 * acted out. Run with Bun in a terminal: `bun run-plugin.mjs <plugin file>`. It
 * calls the plugin's setup with a context whose event stream plays a turn: a
 * permission asked and answered, and a subagent's session that ends before the
 * turn does. "STEP n" is printed after each event, "CLEANED" after the cleanup (which also
 * removes the temporary folder).
 */
const OPENCODE_SMOKE_RUNNER = `import { rmSync } from "node:fs";
import { dirname } from "node:path";
const plugin = (await import(process.argv[2])).default;
// Every event the plugin handles: it must ask for each of them.
const handled = [
	"session.execution.started",
	"session.execution.succeeded",
	"session.execution.failed",
	"session.execution.interrupted",
	"permission.asked",
	"permission.replied",
	"form.created",
	"form.replied",
];
// "short": a turn that starts and asks, quickly (run without a terminal, where nothing must show).
const short = process.argv[3] === "short";
const steps = short
	? [
			["session.execution.started", "main"],
			["permission.asked", "main"],
		]
	: [
			["session.execution.started", "main"],
			["permission.asked", "main"],
			["permission.replied", "main"],
			["session.execution.started", "subagent"],
			["session.execution.succeeded", "subagent"],
			["session.execution.succeeded", "main"],
		];
const gap = short ? 300 : 2500;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
let wanted = [];
const ctx = {
	event: {
		subscribe(options) {
			wanted = options?.types ?? [];
			return (async function* () {
				for (const [index, [type, sessionID]] of steps.entries()) {
					await sleep(index === 0 ? 500 : gap);
					if (wanted.includes(type)) yield { type, data: { sessionID } };
					console.log("STEP " + (index + 1));
				}
			})();
		},
	},
};
const cleanup = await plugin.setup(ctx);
await sleep(500 + gap * steps.length + (short ? 1000 : 3000));
console.log("SUBSCRIBED " + handled.every((type) => wanted.includes(type)));
await cleanup?.();
await sleep(500);
rmSync(dirname(process.argv[2]), { recursive: true, force: true }); // the run's own temporary folder
console.log("CLEANED");
`;
