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

import { open, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, resolve, sep } from "node:path";
import type {
	ClientBootstrap,
	FileStat,
	VertermConfig,
	RestoredSession,
	SessionState,
	SmokeReport,
	LayoutState,
} from "../shared/config";
import { Conversations, readConversation, readConversationImage } from "./agent-conversation";
import { applyFsOperation, forgetListing, fsErrorMessage, type FsHost, listFiles, readFsOperation, searchFiles, SearchTooSlow, writeFile } from "./files";
import { gitCommitDiff, gitCommitFiles, gitDiff, gitIssues, gitLog, gitStatus, gitWorktreeInfo, gitWorktreeList, pullRequest } from "./git";
import { installWorktreeCopy } from "./worktree-copy";
import { defaultShell, expectedBackend } from "./pty";
import { folderLayoutStore } from "./folder-layout";
import { keepAwake } from "./keep-awake";
import { resourceUsage } from "./resources";
import { RootRegistry } from "./roots";
import { buildTex, texTarget } from "./tex";
import { claudeHooksRegistered, claudeReports, codexHooksRegistered, enableClaudeHooks, enableCodexHooks, enableOpencodePlugin, opencodePluginRegistered } from "./agent-hooks";
import { codexHome } from "./codex-config";
import { isDirectory } from "./settings";
import { enableClaudeLimits, usageReport } from "./usage";
import { readBeat, type PageBeat } from "../shared/watchdog";
import { capScrollback, isScrollbackId, scrollbackEnabled, type ScrollbackStore } from "./scrollback";
import { terminalSocketData, terminalSocketHandler, type TerminalSocketData } from "./terminals";
import { readImageBody, removeLeftoverImages, savePastedImage } from "./pasted-images";
import type { PetMirror } from "./pets";
import type { ControlHub } from "./control";
import { PANE_ID } from "../shared/control";
import { fail, json } from "./respond";
import { handleSmokeApi } from "./smoke-routes";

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

/**
 * Make a new file from a request's body (a file dropped into the tree), a piece at a time: it may be larger
 * than fits in memory. Never over one that is there (EEXIST). A file only partly written is removed again.
 */
async function writeNewFile(target: string, body: Request["body"]): Promise<void> {
	const file = await open(target, "wx");
	try {
		for await (const chunk of body ?? []) await file.writeFile(chunk);
		await file.close();
	} catch (error) {
		await file.close().catch(() => {});
		await rm(target, { force: true }).catch(() => {});
		throw error;
	}
}

/** API routes that may take longer than Bun's 10 s request timeout (besides /api/git/*). */
const LONG_REQUESTS = new Set(["/api/tex/build", "/api/pick-folder", "/api/files", "/api/search", "/api/usage"]);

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
	removeLeftoverImages();
	const roots = new RootRegistry();
	const firstRoot = roots.add(options.root);
	// Each folder's own layout and commands (smoke runs: the user's own files and approvals stay in memory).
	const folderLayouts = folderLayoutStore(options.smoke);
	const conversations = new Conversations();

	const awake = keepAwake(options.demo);
	const shells = new Set<TerminalSocketData>();

	const bootstrap = (): ClientBootstrap => ({
		config,
		defaults: options.defaults,
		configError: options.configError,
		root: roots.info(firstRoot)!,
		home: homedir(),
		platform: process.platform,
		defaultShell: defaultShell().shell,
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
				return json({ size: info.size, mtimeMs: info.mtimeMs, dir: info.isDirectory() } satisfies FileStat);
			}

			case "/api/file": {
				if (request.method === "PUT") {
					const target = roots.resolveNew(rootId, relative);
					// The folder it goes in is not there (moved or deleted since), or the path leads out of the folder.
					if (!target) return fail(404, "保存先のフォルダーが見つかりません。移動・削除されていないか確かめてください");
					// A new file (files dropped into the tree): never over one that is there.
					if (query.get("create") === "1") {
						try {
							await writeNewFile(target, request.body);
						} catch (error) {
							if ((error as NodeJS.ErrnoException).code === "EEXIST") return fail(409, "同じ名前のファイルがあります");
							return fail(500, fsErrorMessage(error));
						}
						const root = roots.path(rootId);
						if (root) forgetListing(root);
						return json({ mtimeMs: (await stat(target)).mtimeMs });
					}
					const expected = query.get("mtime");
					// Not a number: refused, rather than saved without the check it asked for.
					if (expected && !Number.isFinite(Number(expected))) return fail(400, "bad mtime");
					let written: Awaited<ReturnType<typeof writeFile>>;
					try {
						written = await writeFile(target, await request.arrayBuffer(), expected ? Number(expected) : null);
					} catch (error) {
						return fail(500, fsErrorMessage(error));
					}
					if (written.ok) return json(written);
					return written.reason === "missing"
						? fail(410, "ディスク上にファイルがありません")
						: fail(409, "ディスク上のファイルが変更されています");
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
					if (error instanceof SearchTooSlow) return fail(400, error.message);
					throw error;
				}
			}

			case "/api/fs": {
				if (!isPost) return fail(405, "method not allowed");
				const operation = readFsOperation(await request.json().catch(() => null));
				if (!operation) return fail(400, "bad operation");
				try {
					await applyFsOperation(roots, rootId, operation, options.fs);
					return json({ ok: true });
				} catch (error) {
					return fail(400, fsErrorMessage(error));
				}
			}

			case "/api/agent/conversation": {
				// The terminal is named, never a file: the transcript is the one its own hook reported.
				const pane = query.get("pane") ?? "";
				if (!PANE_ID.test(pane)) return fail(400, "bad pane");
				const after = Number(query.get("after") ?? 0);
				return json(await readConversation(conversations.path(pane), Number.isSafeInteger(after) && after > 0 ? after : 0, query.get("session")));
			}

			case "/api/agent/conversation-image": {
				const pane = query.get("pane") ?? "";
				const at = Number(query.get("at"));
				const index = Number(query.get("index"));
				if (!PANE_ID.test(pane) || !Number.isSafeInteger(at) || at < 0 || !Number.isSafeInteger(index) || index < 0) return fail(400, "bad request");
				const image = await readConversationImage(conversations.path(pane), query.get("session"), at, index);
				if (!image) return fail(404, "not found");
				return new Response(new Uint8Array(image.bytes), {
					headers: { "content-type": image.type, "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "sandbox; default-src 'none'" },
				});
			}

			case "/api/agent/image": {
				// The page sends bytes and is told the path: it never names a file.
				if (!isPost) return fail(405, "method not allowed");
				const bytes = await readImageBody(request.body);
				if (!bytes) return fail(413, "画像が大きすぎます（32 MB まで）");
				const path = await savePastedImage(bytes);
				return path ? json({ path }) : fail(400, "貼り付けられる画像は PNG、JPEG、GIF、WebP です");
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

			case "/api/git/worktrees": {
				const root = roots.path(rootId);
				if (!root) return fail(404, "unknown root");
				const info = await gitWorktreeInfo(root);
				// The command typed next calls the script: put it back if it is gone since the launch.
				if (info?.include) await installWorktreeCopy();
				return json({ info });
			}

			case "/api/git/worktree-list": {
				const root = roots.path(rootId);
				return root ? json({ list: await gitWorktreeList(root) }) : fail(404, "unknown root");
			}

			case "/api/git/issues": {
				const root = roots.path(rootId);
				return root ? json({ issues: await gitIssues(root) }) : fail(404, "unknown root");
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

			case "/api/keep-awake": {
				if (!isPost) return json(awake.state());
				const { on } = await jsonBody(request);
				try {
					return json(await awake.set(on === true));
				} catch (error) {
					return fail(400, error instanceof Error ? error.message : String(error));
				}
			}

			case "/api/resources":
				return json({ usage: await resourceUsage([...shells].flatMap((data) => (data.session?.pid ? [{ pane: data.pane, pid: data.session.pid }] : []))) });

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
						// The groups as saved, if they are whole: a file edited by hand (or cut short) falls back to the one layout.
						const groups = Array.isArray(workspace.groups) ? workspace.groups : [];
						const whole = groups.length > 0 && groups.every((group) => group !== null && typeof group === "object" && typeof group.layout === "object" && group.layout !== null && (group.name === null || typeof group.name === "string"));
						const activeGroup = workspace.activeGroup;
						const inRange = typeof activeGroup === "number" && Number.isInteger(activeGroup) && activeGroup >= 0 && activeGroup < groups.length;
						workspaces.push({ root: info, layout: workspace.layout, ...(whole ? { groups, activeGroup: inRange ? activeGroup : 0 } : {}) });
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

		}
		// Smoke runs only: the routes the in-app test uses to set its scene (src/bun/smoke-routes.ts).
		return options.smoke && pathname.startsWith("/api/smoke") ? handleSmokeApi(pathname, request, { options, roots, config }) : null;
	};

	// The port the `verterm` command calls, known once the server listens (shells start after that).
	let controlPort = 0;
	const server = Bun.serve<TerminalSocketData>({
		hostname: "127.0.0.1",
		port: 0,
		// Bun refuses bodies over 128 MB by default: a video dropped into the tree was "413 Request Entity Too Large".
		maxRequestBodySize: Number.MAX_SAFE_INTEGER,
		async fetch(request, srv) {
			const url = new URL(request.url);
			const host = request.headers.get("host") ?? "";
			if (host !== `127.0.0.1:${srv.port}` && host !== `localhost:${srv.port}`) {
				return fail(403, "bad host");
			}
			const { pathname, searchParams } = url;
			// The `verterm` command: its own key, never the page's token (src/bun/control.ts).
			// It waits up to 15 s for the view's answer, past Bun's 10 s request timeout:
			// the timeout is turned off once the key is checked.
			if (pathname === "/control") return options.control.handle(request, () => srv.timeout(request, 0));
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
				// Smoke runs: start the shell late, so that typing before it is ready can be checked.
				if (options.smoke && searchParams.get("slow") === "1") data.startDelayMs = 1000;
				return srv.upgrade(request, { data }) ? undefined : fail(400, "websocket upgrade failed");
			}

			// Bun closes a request that has no response after 10 s. These may wait longer
			// (a TeX build up to 5 minutes, git up to 20 s, the folder dialog while it is
			// open, a search through a large folder, the usage of a `gh` that does not answer),
			// so the server's limit is turned off for them.
			if (LONG_REQUESTS.has(pathname) || pathname.startsWith("/api/git/")) srv.timeout(request, 0);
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
		}, options.pets, shells, conversations, async () => options.demo || (await claudeReports())),
	});

	controlPort = server.port ?? 0;
	return {
		port: server.port,
		url: `http://127.0.0.1:${server.port}/?t=${options.token}`,
		stop: () => server.stop(true),
	};
}
