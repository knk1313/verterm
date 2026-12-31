import type { PageBeat } from "../shared/watchdog";
import type {
	ClientBootstrap,
	FileStat,
	FsOperation,
	FolderLayoutInfo,
	FolderLayoutSource,
	FolderLayoutSpec,
	HookAgent,
	VertermConfig,
	LayoutState,
	GitCommitFile,
	GitHistory,
	GitIssue,
	GitStatus,
	GitWorktree,
	GitWorktreeInfo,
	PullRequest,
	RestoredSession,
	RootInfo,
	SearchResult,
	SessionState,
	TreeEntry,
	UsageReport,
	UsageProvider,
	KeepAwake,
	ResourceUsage,
} from "../shared/config";
import type { ConversationPage, ImageRef } from "../shared/conversation";
import type { TexBuildResult, TexTarget } from "../shared/tex";
import type { ControlReply, ControlRequest } from "../shared/control";
import type { CompositionEnding } from "./terminal-input";

// The token arrives in the page's URL. It is taken out of the address at once
// (so it cannot leak through a referrer or a copied URL) and kept for this
// tab only, which is enough to survive a reload.
function takeToken(): string {
	const fromUrl = new URLSearchParams(location.search).get("t");
	try {
		if (fromUrl) {
			sessionStorage.setItem("verterm.token", fromUrl);
			history.replaceState(null, "", location.pathname);
		}
		return fromUrl ?? sessionStorage.getItem("verterm.token") ?? "";
	} catch {
		return fromUrl ?? ""; // storage or history unavailable: keep working
	}
}
const token = takeToken();

function apiUrl(path: string, params: Record<string, string | number> = {}): string {
	const query = new URLSearchParams({ t: token });
	for (const [key, value] of Object.entries(params)) query.set(key, String(value));
	return `${path}?${query}`;
}

async function readErrorMessage(response: Response): Promise<string> {
	let message = `${response.status} ${response.statusText}`;
	try {
		message = ((await response.json()) as { error?: string }).error ?? message;
	} catch {
		// not JSON
	}
	return message;
}

async function request<T>(path: string, params: Record<string, string | number> = {}, init?: RequestInit): Promise<T> {
	const response = await fetch(apiUrl(path, params), init);
	if (!response.ok) throw new Error(await readErrorMessage(response));
	return (await response.json()) as T;
}

const post = (body?: unknown): RequestInit => ({
	method: "POST",
	headers: { "content-type": "application/json" },
	body: JSON.stringify(body ?? {}),
});

/** File and terminal access scoped to one workspace folder. */
export interface RootApi {
	/** Id of the root these calls are scoped to. */
	readonly id: string;
	tree(path: string): Promise<TreeEntry[]>;
	stat(path: string): Promise<FileStat>;
	fileUrl(path: string): string;
	fileBytes(path: string): Promise<Uint8Array>;
	info(): Promise<RootInfo>;
	/** `cwd`: absolute directory to start the shell in (default: the root). `pane`: the tab's id, handed to the shell (VERTERM_PANE_ID). */
	ptySocket(cols: number, rows: number, cwd?: string | null, pane?: string | null): WebSocket;
	/** Save text. With `mtimeMs`, fails with a ConflictError if the file changed on disk, a MissingError if it is gone. */
	writeText(path: string, text: string, mtimeMs?: number): Promise<{ mtimeMs: number }>;
	/** Make a new file with these bytes. Fails (ConflictError) if something is there already: never overwrites. */
	writeNew(path: string, body: Blob): Promise<{ mtimeMs: number }>;
	/** Every file under the root (honours .gitignore inside a repository). */
	files(): Promise<string[]>;
	search(query: string, options: { caseSensitive: boolean; regex: boolean }): Promise<SearchResult>;
	fs(operation: FsOperation): Promise<void>;
	gitStatus(): Promise<GitStatus>;
	gitDiff(path: string): Promise<string>;
	gitLog(limit?: number, skip?: number): Promise<GitHistory>;
	gitCommitFiles(commit: string): Promise<GitCommitFile[]>;
	gitCommitDiff(commit: string, path: string): Promise<string>;
	pullRequest(): Promise<PullRequest | null>;
	/** What a new worktree needs to know; null outside a repository. */
	gitWorktrees(): Promise<{ info: GitWorktreeInfo | null }>;
	/** The worktrees besides the main one; null outside a repository. */
	gitWorktreeList(): Promise<{ list: { main: string; trees: GitWorktree[] } | null }>;
	/** Open GitHub issues; null when `gh` cannot list them. */
	gitIssues(): Promise<{ issues: GitIssue[] | null }>;
	/** What building this .tex file works on (its `%!TEX root`) and the PDF it makes. */
	texTarget(path: string): Promise<TexTarget>;
	/** Build a .tex file with the command in the settings (one build at a time per document). */
	buildTex(path: string): Promise<TexBuildResult>;
}

/** Smoke runs: start the shells of terminals opened from now on a second late (the server honours it only in smoke runs). */
export const smokeTerminals = { slowStart: false };

/** The file on disk is newer than the copy being saved. */
export class ConflictError extends Error {}

/** The file is no longer on disk (renamed, moved or deleted) where a save expected it. */
export class MissingError extends Error {}

export const api = {
	config: () => request<ClientBootstrap>("/api/config"),
	pickFolder: () => request<{ root: RootInfo | null }>("/api/pick-folder", {}, post()),
	openExternal: (url: string) => request("/api/open-external", {}, post({ url })),
	/** What was added to the Claude Code conversation of a terminal (its pane id) since `after` of `session`. */
	conversation: (pane: string, after: number, session: string | null) =>
		request<ConversationPage>("/api/agent/conversation", { pane, after, ...(session ? { session } : {}) }),
	/** The address of an image in a message of that conversation. */
	conversationImageUrl: (pane: string, session: string, { at, index }: ImageRef) => apiUrl("/api/agent/conversation-image", { pane, session, at, index }),
	/** Save an image pasted into the conversation's box; resolves to its path, for Claude Code to attach. */
	saveImage: async (image: Blob): Promise<string> => {
		const response = await fetch(apiUrl("/api/agent/image", {}), { method: "POST", body: image });
		if (!response.ok) throw new Error(await readErrorMessage(response));
		return ((await response.json()) as { path: string }).path;
	},
	smoke: (report: unknown) => request("/api/smoke", {}, post(report)),
	/** Smoke runs only: the scratch scrollback folder's permissions, after the launch tidy-up for `tidy` if given. */
	smokeScrollback: (tidy?: SessionState) =>
		request<{ dirMode: number | null; files: { id: string; mode: number }[] }>("/api/smoke/scrollback", {}, post({ tidy })),
	/** Smoke runs only: what the running app's Info.plist says (macOS). */
	smokeInfoPlist: () => request<{ microphone: string | null; plist?: string; dockIcon: boolean; icon?: string }>("/api/smoke/info-plist"),
	/** Codex's usage read from a log written as the desktop app writes it (src/bun/usage/codex.ts). */
	smokeCodexUsage: () => request<{ provider: UsageProvider; at: number }>("/api/smoke/codex-usage", {}, post()),
	/** Smoke runs only: a change in the app (`before` -> `edited`, differences from the defaults) saved over a config.json holding `onDisk`, in a scratch folder. */
	smokeConfigFile: (onDisk: string, before: unknown, edited: unknown) => request<{ saved: unknown; files: number }>("/api/smoke/config-file", {}, post({ onDisk, before, edited })),
	/** Smoke runs only: the changes listed, and their diffs, after `git rm gone.txt` in a scratch repository (`never`: of a file it never had). */
	smokeGitRemoved: () => request<{ files: GitStatus["files"]; diff: string; never: string }>("/api/smoke/git-removed", {}, post()),
	/** Smoke runs only: a scratch repository with one commit, opened as a root; with `remove`, that folder and its worktrees are deleted. */
	smokeTaskRepo: (remove?: string) => request<{ root: RootInfo }>("/api/smoke/task-repo", {}, post({ remove })),
	/** Antigravity's usage parsed from a sample `agy usage --json` payload (src/bun/usage/antigravity.ts). */
	smokeAntigravityUsage: () => request<{ provider: UsageProvider }>("/api/smoke/antigravity-usage", {}, post()),
	/** Smoke runs only: a growing session log read in steps (src/bun/usage/logs.ts). */
	smokeGrowingLog: () => {
		type Read = { found: number[]; bytesRead: number; opens: number; size: number };
		return request<{ first: Read; grown: Read; unchanged: Read; rewritten: Read }>("/api/smoke/growing-log", {}, post());
	},
	smokeSnapshot: (name: string) => request<{ path: string | null }>("/api/smoke/snapshot", {}, post({ name })),
	/** Smoke runs only: resize the native window (its frame afterwards), or just read its frame. */
	smokeResize: (width: number, height: number) => request<{ width: number; height: number }>("/api/smoke/window-size", {}, post({ width, height })),
	smokeWindowSize: () => request<{ width: number; height: number }>("/api/smoke/window-size"),
	/**
	 * Smoke runs only: the real hook script in a made-up home, next to what an earlier version left
	 * there; with `tidy`, after launch's tidy-up of it (src/bun/verterm-home.ts). `left`: what ~/.verterm holds.
	 */
	smokeAgentHook: (tidy = false) => request<{ home: string; script: string; left: string[] }>("/api/smoke/agent-hook", {}, post({ tidy })),
	/** Smoke runs only: the desktop pet's state files verTerm wrote (file name -> contents; see src/bun/pets.ts). */
	smokePets: () => request<{ files: Record<string, { session_id: string; state: string; work_kind: string | null; then: string | null; event: string }> }>("/api/smoke/pets", {}, post({})),
	/** Smoke runs only (POSIX): the OpenCode plugin written into a temporary folder, and a script that plays OpenCode's part (see src/bun/server.ts). */
	smokeOpencodePlugin: () => request<{ file: string; runner: string; home: string; registered: boolean; bun: string }>("/api/smoke/opencode-plugin", {}, post({})),
	/** Smoke runs only: register the agent hook with the made-up $CODEX_HOME of scripts/smoke.mjs (`fresh`: a folder inside it that does not exist yet). */
	smokeCodexHooks: (fresh = false) =>
		request<{ written: string[][]; registered: boolean; config: string; notify: unknown; hooks: { hooks?: Record<string, { hooks?: { command?: string }[] }[]> } }>("/api/smoke/codex-hooks", {}, post({ fresh })),
	/** Smoke runs only: register over Claude Code settings (in memory) that run copies of the scripts left elsewhere. */
	smokeStaleRegistrations: () =>
		request<{
			reportsBefore: boolean;
			earlierRegistered: boolean;
			earlierReports: boolean;
			hooksBefore: boolean;
			hooksAfter: boolean;
			hooks: { hooks: Record<string, { hooks?: { command?: string }[] }[]> };
			statusBefore: boolean;
			statusAfter: boolean;
			statusLine: { statusLine: { command: string } };
			shellLine: { statusLine: { command: string } };
		}>("/api/smoke/stale-registrations", {}, post()),
	agentHooks: () => request<Record<HookAgent, boolean>>("/api/agent-hooks"),
	enableAgentHooks: (agent: HookAgent) => request<Record<HookAgent, boolean>>("/api/agent-hooks", {}, post({ agent })),
	enableClaudeLimits: () => request("/api/usage/claude-limits", {}, post()),
	keepAwake: () => request<KeepAwake>("/api/keep-awake"),
	setKeepAwake: (on: boolean) => request<KeepAwake>("/api/keep-awake", {}, post({ on })),
	resources: async () => (await request<{ usage: ResourceUsage | null }>("/api/resources")).usage,
	usage: (refresh = false) => request<UsageReport>("/api/usage", refresh ? { refresh: "1" } : {}),
	saveConfig: (config: VertermConfig) =>
		request<{ config: VertermConfig }>("/api/config", {}, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(config) }),
	/** The panes and tabs last used in this folder, if it was open before. */
	projectLayout: async (rootId: string) => (await request<{ layout: LayoutState | null }>("/api/project-layout", { root: rootId })).layout,
	/** The folder's own layout and commands (.verterm/layout.json, ~/.verterm/layouts.json). */
	folderLayout: (rootId: string) => request<FolderLayoutInfo>("/api/folder-layout", { root: rootId }),
	/** Approve the folder's .verterm/layout.json as it was read (`hash`); false when it changed since. */
	trustFolderLayout: async (rootId: string, hash: string) => (await request<{ trusted: boolean }>("/api/folder-layout/trust", {}, post({ root: rootId, hash }))).trusted,
	saveFolderLayout: (rootId: string, target: FolderLayoutSource, layout: FolderLayoutSpec) =>
		request<{ ok: true }>("/api/folder-layout/save", {}, post({ root: rootId, target, layout })),
	/** The page's heartbeat (src/mainview/watchdog.ts). */
	heartbeat: (beat: PageBeat) => request<{ ok: boolean }>("/api/heartbeat", {}, post(beat)),
	/** The `verterm` command's next request (a long poll: null after a while without one). */
	controlNext: () => request<{ id: number; request: ControlRequest } | null>("/api/control/next"),
	controlReply: (id: number, reply: ControlReply) => request<{ taken: boolean }>("/api/control/reply", {}, post({ id, reply })),
	smokeFolderLayout: (text: string | null, remove = false, notFolder = false) =>
		request<{ root?: RootInfo }>("/api/smoke/folder-layout", {}, post({ text, remove, notFolder })),
	session: async () => (await request<{ session: RestoredSession | null }>("/api/session")).session,
	/** Persist the layout. `keepalive` lets the request outlive a closing window. */
	saveSession: (session: SessionState) =>
		fetch(apiUrl("/api/session"), {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(session),
			keepalive: true,
		}),
	/** A terminal tab's text kept from the previous run (null if none, or the option is off). */
	scrollback: (id: string) => request<{ text: string | null; savedAt: number | null }>("/api/scrollback", { id }),
	/** Keep a terminal's text for the next run (ignored while the option is off). `keepalive` as for saveSession. */
	saveScrollback: (id: string, text: string, keepalive = false) =>
		request<{ saved: boolean }>("/api/scrollback", { id }, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }), keepalive }),
	/** Forget a terminal's text (its tab was closed). */
	deleteScrollback: (id: string) => request("/api/scrollback", { id }, { method: "DELETE", keepalive: true }),
	/** Tell the main process which tabs hold unsaved edits (it asks before quitting). */
	reportUnsaved: (titles: string[]) =>
		request("/api/unsaved", {}, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ titles }) }),
	/** Set the native window's title (what other apps, such as activity trackers, read). */
	setWindowTitle: (title: string) =>
		request("/api/window-title", {}, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ title }) }),
	/** The native window's title as set (smoke runs only). */
	windowTitle: () => request<{ title: string }>("/api/window-title"),
	/** Show an OS notification. */
	notify: (title: string, body: string) => request("/api/notify", {}, post({ title, body })),
	/** Write a composition that ended on its own into verterm.log (#89). */
	reportComposition: (ending: CompositionEnding) => request<{ ok: boolean; line: string }>("/api/ime-report", {}, post(ending)),
	forRoot(root: string): RootApi {
		return {
			id: root,
			tree: (path) => request<TreeEntry[]>("/api/tree", { root, path }),
			stat: (path) => request<FileStat>("/api/stat", { root, path }),
			fileUrl: (path) => apiUrl("/api/file", { root, path }),
			async fileBytes(path) {
				const response = await fetch(apiUrl("/api/file", { root, path }));
				if (!response.ok) throw new Error(`${path}: ${response.status} ${response.statusText}`);
				return new Uint8Array(await response.arrayBuffer());
			},
			info: () => request<RootInfo>("/api/root", { root }),
			async writeText(path, text, mtimeMs) {
				const params: Record<string, string | number> = { root, path };
				if (mtimeMs !== undefined) params.mtime = mtimeMs;
				const response = await fetch(apiUrl("/api/file", params), { method: "PUT", body: text }).catch((error: unknown) => {
					throw new Error(`保存できません: ${error instanceof Error ? error.message : String(error)}`);
				});
				if (response.status === 409) throw new ConflictError("ディスク上のファイルが変更されています");
				if (response.status === 410) throw new MissingError("ディスク上にファイルがありません");
				if (!response.ok) throw new Error(`保存できません: ${await readErrorMessage(response)}`);
				return (await response.json()) as { mtimeMs: number };
			},
			async writeNew(path, body) {
				const response = await fetch(apiUrl("/api/file", { root, path, create: 1 }), { method: "PUT", body }).catch((error: unknown) => {
					throw new Error(`${path}: 書き込めません: ${error instanceof Error ? error.message : String(error)}`);
				});
				if (response.status === 409) throw new ConflictError(`${path}: ${await readErrorMessage(response)}`);
				if (!response.ok) throw new Error(`${path}: ${await readErrorMessage(response)}`);
				return (await response.json()) as { mtimeMs: number };
			},
			files: () => request<string[]>("/api/files", { root }),
			search: (query, options) =>
				request<SearchResult>("/api/search", {
					root,
					q: query,
					case: options.caseSensitive ? "1" : "0",
					regex: options.regex ? "1" : "0",
				}),
			fs: async (operation) => {
				await request("/api/fs", { root }, post(operation));
			},
			gitStatus: () => request<GitStatus>("/api/git/status", { root }),
			gitDiff: async (path) => (await request<{ diff: string }>("/api/git/diff", { root, path })).diff,
			gitLog: (limit = 50, skip = 0) => request<GitHistory>("/api/git/log", { root, limit, skip }),
			gitCommitFiles: async (commit) => (await request<{ files: GitCommitFile[] }>("/api/git/commit-files", { root, commit })).files,
			gitCommitDiff: async (commit, path) => (await request<{ diff: string }>("/api/git/commit-diff", { root, commit, path })).diff,
			pullRequest: async () => (await request<{ pr: PullRequest | null }>("/api/git/pr", { root })).pr,
			gitWorktrees: () => request<{ info: GitWorktreeInfo | null }>("/api/git/worktrees", { root }),
			gitWorktreeList: () => request<{ list: { main: string; trees: GitWorktree[] } | null }>("/api/git/worktree-list", { root }),
			gitIssues: () => request<{ issues: GitIssue[] | null }>("/api/git/issues", { root }),
			texTarget: (path) => request<TexTarget>("/api/tex/target", { root, path }),
			buildTex: (path) => request<TexBuildResult>("/api/tex/build", { root, path }, post()),
			ptySocket(cols, rows, cwd, pane) {
				const params: Record<string, string | number> = { root, cols, rows };
				if (cwd) params.cwd = cwd;
				if (pane) params.pane = pane;
				if (smokeTerminals.slowStart) params.slow = 1;
				const url = new URL(apiUrl("/ws/pty", params), location.href);
				url.protocol = "ws:";
				const socket = new WebSocket(url);
				socket.binaryType = "arraybuffer";
				return socket;
			},
		};
	},
};
