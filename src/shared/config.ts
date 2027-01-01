// Shape of the verTerm configuration. Defaults live in /verterm.config.ts and can
// be overridden at runtime by ~/.verterm/config.json (no rebuild needed).

import type { ThemeColors } from "./themes";

export interface VertermConfig {
	/** Folder opened on launch when no session is restored. null = the home folder. */
	workspace: string | null;
	/** Colours: a built-in theme (see themes.ts), optionally edited colour by colour. */
	theme: ThemeColors;
	terminal: {
		/** Shell executable. null = $SHELL on macOS/Linux, PowerShell on Windows. */
		shell: string | null;
		shellArgs: string[] | null;
		/** Default text colour. null = theme.text. */
		foreground: string | null;
		fontFamily: string;
		fontSize: number;
		scrollback: number;
		cursorBlink: boolean;
		/** macOS: Option+key sends ESC and the key, as Alt does (Ghostty's macos-option-as-alt). Off: Option types its character (å, ¥). */
		optionAsAlt: boolean;
	};
	explorer: {
		/** Entry names hidden from the file tree. */
		exclude: string[];
		showHidden: boolean;
	};
	preview: {
		/** Re-render an open preview when the file changes on disk. */
		autoReload: boolean;
		/** Text files larger than this are not loaded into the code viewer. */
		maxTextBytes: number;
		/**
		 * Opening a file while a terminal is in front puts it in a neighbouring
		 * pane (splitting once if needed) instead of covering the terminal.
		 */
		openBeside: boolean;
	};
	editor: {
		/** Save edits automatically after a pause in typing (milliseconds), or false. */
		autoSaveDelay: number | false;
	};
	session: {
		/** Reopen the previous workspaces, splits and tabs on launch. */
		restore: boolean;
		/**
		 * Also keep each terminal's text (the normal screen, plain text) and show
		 * it again in the same tab. Off by default: output can hold secrets.
		 * Turning it off deletes what was kept (see src/bun/scrollback.ts).
		 */
		restoreScrollback: boolean;
		/** How many of a terminal's last lines are kept (at most 10000). */
		scrollbackLines: number;
		/**
		 * A Claude Code or Codex conversation that was running in a terminal when
		 * verTerm quit: "ask" offers to resume it in the restored tab (a button),
		 * "auto" types the resume command there, "off" does nothing. Needs the
		 * agent's hooks (src/bun/agent-hooks.ts) and session.restore.
		 */
		resumeAgents: "ask" | "auto" | "off";
	};
	notifications: {
		/** Also show agent notifications as desktop (OS) notifications. */
		desktop: boolean;
	};
	browser: {
		/** Up to three sites shown as cards on a new browser tab ("github.com", "localhost:3000"). */
		shortcuts: string[];
	};
	tex: {
		/** Build a .tex file when it is saved or changes on disk, and show the PDF beside it (src/bun/tex.ts). */
		build: boolean;
		/**
		 * The build command, run without a shell in the file's folder, with the
		 * file name added as its last argument. Quotes keep spaces in one argument.
		 */
		command: string;
	};
	usage: {
		/** Show AI plan usage (Claude, OpenAI Codex, GitHub Copilot) at the bottom of the sidebar. */
		show: boolean;
		/** The panel is folded to its compact form (toggled by clicking its heading; kept between launches). */
		collapsed: boolean;
		/** The folded form: one line of short bars per service, or one pie per service in a row. */
		compact: UsageCompactStyle;
	};
	conversation: {
		/** Show a Claude Code session as a conversation as soon as one is known (off: only when switched to). */
		auto: boolean;
	};
	statusBar: {
		/** The bar under the window: keep awake, listening ports, CPU and memory of the terminals. */
		show: boolean;
	};
	/**
	 * Keyboard shortcuts, cmux-compatible by default. Each action takes a list
	 * of chords such as "cmd+shift+d". Modifiers: cmd, ctrl, alt, shift.
	 * Keys: a-z, 0-9, [, ], \\, `, =, -, ,, ., /, tab, enter, left, right, up, down.
	 * Windows/Linux have no Cmd key: there "cmd" means Ctrl+Shift and a chord's
	 * own "shift" becomes Alt (so cmd+shift+d is Ctrl+Shift+Alt+D), which keeps
	 * plain Ctrl+letter free for the shell.
	 */
	keys: Record<KeyAction, string[]>;
}

export type KeyAction =
	| "newWorkspace"
	| "closeWorkspace"
	| "nextWorkspace"
	| "prevWorkspace"
	| "moveWorkspaceLeft"
	| "moveWorkspaceRight"
	| "newGroup"
	| "closeGroup"
	| "nextGroup"
	| "prevGroup"
	| "moveGroupUp"
	| "moveGroupDown"
	| "newTab"
	| "closeTab"
	| "nextTab"
	| "prevTab"
	| "splitRight"
	| "splitDown"
	| "focusLeft"
	| "focusRight"
	| "focusUp"
	| "focusDown"
	| "toggleSidebar"
	| "toggleFilePanel"
	| "openFolder"
	| "quickOpen"
	| "searchFiles"
	| "find"
	| "jumpToUnread"
	| "jumpAnywhere"
	| "toggleNotifications"
	| "openBrowser"
	| "focusTerminal"
	| "commandPalette"
	| "zoomIn"
	| "zoomOut"
	| "zoomReset"
	| "clearTerminal"
	| "toggleConversation"
	| "openSettings"
	| "newTask"
	| "cleanWorktrees"
	| "newParent";

/** An open GitHub issue, as `gh issue list` gives it. The title is anyone's text. */
export interface GitIssue {
	number: number;
	title: string;
	updatedAt: string;
}

/** What a new worktree needs to know of a repository. */
export interface GitWorktreeInfo {
	/** The main worktree's folder, also when asked from another worktree. */
	main: string;
	/** The branch checked out where it was asked (a short hash when detached). */
	current: string | null;
	/** Local branches. */
	branches: string[];
	/** The main folder has a .worktreeinclude: files to copy into a new worktree. */
	include: boolean;
}

/** A worktree besides the main one, and what would be lost with it. */
export interface GitWorktree {
	path: string;
	/** null when detached. */
	branch: string | null;
	locked: boolean;
	/** Its folder is gone (deleted by hand): only git's record of it, and its branch, are left. */
	missing: boolean;
	/** Files changed or untracked; null if git could not tell. */
	changes: number | null;
	/** Commits the default branch does not have (0 once a pull request with them was merged); null if git could not tell. */
	ahead: number | null;
	/** The merged pull request whose last commit is the one checked out here. */
	mergedPr: number | null;
}

export function defineConfig(config: VertermConfig): VertermConfig {
	return config;
}

/** Lines of a terminal's text kept between launches at most (session.scrollbackLines is capped to it). */
export const MAX_SCROLLBACK_LINES = 10_000;

/** Equal as JSON: the same data, whatever objects hold it. */
export const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Recursively merge `over` into `base`. Arrays and scalars are replaced. */
export function mergeConfig<T>(base: T, over: unknown): T {
	if (over === undefined) return base;
	if (
		base === null ||
		typeof base !== "object" ||
		Array.isArray(base) ||
		over === null ||
		typeof over !== "object" ||
		Array.isArray(over)
	) {
		return over as T;
	}
	const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
	for (const [key, value] of Object.entries(over as Record<string, unknown>)) {
		out[key] = mergeConfig(out[key], value);
	}
	return out as T;
}

/** Copy `from` into `target` key by key, keeping `target`'s nested objects (holders of a reference stay current). */
export function assignConfig(target: Record<string, unknown>, from: Record<string, unknown>) {
	for (const [key, value] of Object.entries(from)) {
		const current = target[key];
		if (current && value && typeof current === "object" && typeof value === "object" && !Array.isArray(current) && !Array.isArray(value)) {
			assignConfig(current as Record<string, unknown>, value as Record<string, unknown>);
		} else {
			target[key] = value;
		}
	}
}

/**
 * The part of `config` that differs from `defaults`, limited to keys the
 * defaults know and to values of a plausible type. This is what gets written
 * to ~/.verterm/config.json, so a later change of a default still reaches users.
 * It also filters what is read back from that file (a hand-edited
 * `"terminal": null` must not replace the whole section).
 */
export function configOverrides(defaults: unknown, config: unknown, path = ""): unknown {
	if (defaults !== null && typeof defaults === "object" && !Array.isArray(defaults)) {
		if (config === null || typeof config !== "object" || Array.isArray(config)) return undefined;
		const out: Record<string, unknown> = {};
		for (const [key, base] of Object.entries(defaults)) {
			const value = configOverrides(base, (config as Record<string, unknown>)[key], path ? `${path}.${key}` : key);
			if (value !== undefined) out[key] = value;
		}
		return Object.keys(out).length > 0 ? out : undefined;
	}
	if (config === undefined || sameJson(config, defaults)) return undefined;
	return plausibleValue(defaults, config, path) ? config : undefined;
}

const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");

/**
 * Settings whose values the default alone does not describe: one of a few
 * words, or a default (null, false) of another type than the value that
 * replaces it. Keyed by the setting's path in VertermConfig.
 */
const SPECIAL_VALUES: Record<string, (value: unknown) => boolean> = {
	"terminal.shellArgs": (value) => value === null || isStringList(value),
	"editor.autoSaveDelay": (value) => value === false || (typeof value === "number" && Number.isFinite(value)),
	"session.resumeAgents": (value) => value === "ask" || value === "auto" || value === "off",
	"usage.compact": (value) => value === "bar" || value === "pie",
};

/** Is `value` of the kind the setting at `path` takes? Its default says which, but for SPECIAL_VALUES. */
function plausibleValue(base: unknown, value: unknown, path: string): boolean {
	const special = SPECIAL_VALUES[path];
	if (special) return special(value);
	// A list in the defaults (shortcut chords, excluded names) takes a list of strings only.
	if (Array.isArray(base)) return isStringList(value);
	// Unset by default (the folder to open, the shell, the text colour): a string sets it.
	if (base === null) return value === null || typeof value === "string";
	if (typeof base === "number") return typeof value === "number" && Number.isFinite(value);
	return typeof value === typeof base && (typeof base === "string" || typeof base === "boolean");
}

/** One tab as remembered between launches. */
export type TabState =
	| {
			kind: "terminal";
			cwd: string | null;
			/** Random id naming the tab's saved text (session.restoreScrollback). Absent in sessions saved before it existed. */
			id?: string;
			/** Command to run once the shell is up: only in a folder's own layout (.verterm/layout.json), never in a saved session. */
			command?: string;
			/** The agent conversation running in it, to resume (session.resumeAgents). Unchecked when read back: see agentSession(). */
			resume?: AgentSession;
	  }
	| { kind: "file" | "diff"; path: string }
	| { kind: "browser"; url: string };

/** Where a folder's layout or command is written: the folder's own .verterm/layout.json, or the user's ~/.verterm/layouts.json. */
export type FolderLayoutSource = "repo" | "personal";

/** A named command a folder offers in the command palette. */
export interface FolderCommand {
	name: string;
	command: string;
	source: FolderLayoutSource;
}

/** A folder's own layout and commands, as the view gets them (src/bun/folder-layout.ts). */
export interface FolderLayoutInfo {
	/** The layout to open the folder with (terminal tabs may carry a command), or null. */
	layout: LayoutState | null;
	layoutSource: FolderLayoutSource | null;
	commands: FolderCommand[];
	/** Every command the folder's file can run (its layout's, then its commands): what approving it covers. */
	repoCommands: string[];
	/** The folder's file may run its commands: it has none, or the user approved this very content. */
	trusted: boolean;
	/** The folder's file's hash as read, to approve exactly that content; null when there is no file. */
	hash: string | null;
	/** Why a file was (partly) not used, to show; null when all was well. */
	error: string | null;
}

/** A layout as written in .verterm/layout.json: a split of two, or a pane of terminal tabs. */
export type FolderLayoutSpec =
	| { direction: "row" | "column"; ratio?: number; a: FolderLayoutSpec; b: FolderLayoutSpec }
	| { tabs: { cwd?: string; command?: string }[] };

/** `layout` without the agent conversations to resume (a folder's own layout reopens later, when they are long over). */
export function withoutResume(layout: LayoutState): LayoutState {
	if (layout.type === "split") return { ...layout, a: withoutResume(layout.a), b: withoutResume(layout.b) };
	return {
		...layout,
		tabs: layout.tabs.map((tab) => {
			if (tab.kind !== "terminal" || !tab.resume) return tab;
			const { resume: _resume, ...rest } = tab;
			return rest;
		}),
	};
}

/** A pane layout as remembered between launches (mirrors the split tree). */
export type LayoutState =
	| { type: "pane"; tabs: TabState[]; active: number; focused: boolean }
	| { type: "split"; direction: "row" | "column"; ratio: number; a: LayoutState; b: LayoutState };

/** One group of a workspace as saved: its name (null: named after the tab in front) and its panes. */
export interface GroupState {
	name: string | null;
	layout: LayoutState;
}

/**
 * A workspace as saved. `layout` is the group that was on screen: all there was before groups, and
 * still what the folder is reopened with (project layouts). `groups` holds every group, that one
 * included, in the sidebar's order; absent in sessions saved before groups existed.
 */
export interface WorkspaceState {
	root: string;
	layout: LayoutState;
	groups?: GroupState[];
	activeGroup?: number;
}

export interface SessionState {
	version: 1;
	workspaces: WorkspaceState[];
	active: number;
	sidebarWidth: number | null;
	panelWidth: number | null;
	sidebarHidden: boolean;
	panelHidden: boolean;
}

/** A saved session with its folders already registered as roots. */
export interface RestoredSession extends Omit<SessionState, "workspaces"> {
	workspaces: (Omit<WorkspaceState, "root"> & { root: RootInfo })[];
}

/** A folder the view may browse. Files are addressed as (root id, relative path). */
export interface RootInfo {
	id: string;
	path: string;
	name: string;
	/** Path with the home directory shortened to "~". */
	display: string;
	/** Current git branch, or null outside a repository. */
	branch: string | null;
}

/** What the view receives from GET /api/config. */
export interface ClientBootstrap {
	config: VertermConfig;
	/** The built-in configuration, for "reset" in the settings. */
	defaults: VertermConfig;
	/** Why ~/.verterm/config.json was not (fully) used at launch (shown once as a toast), or null. */
	configError: string | null;
	root: RootInfo;
	/** The home folder, to show a path as "~/..." before the server has named it (a restored tab's folder). */
	home: string;
	platform: string;
	/** The shell a terminal starts when the settings name none. */
	defaultShell: string;
	ptyBackend: string;
	smoke: boolean;
}

/** The agents whose hooks verTerm can register from its settings (see src/bun/agent-hooks.ts). */
export type HookAgent = "claude" | "codex" | "opencode";

/** How an agent's name (as its hooks report it) is shown: "Claude", "Codex", "OpenCode", "Antigravity", "lca". */
export function agentTitle(agent: string): string {
	const known: Record<string, string> = { opencode: "OpenCode", lca: "lca", agy: "Antigravity", antigravity: "Antigravity" };
	return known[agent] ?? agent.replace(/^./, (first) => first.toUpperCase());
}

/** The agents whose conversation a restored terminal can resume (session.resumeAgents). */
export type ResumableAgent = "claude" | "codex";

/**
 * What an agent's session id may look like (Claude Code's and Codex's are
 * UUIDs). It goes into a command typed into a shell, so nothing a shell would
 * read as more than one plain word. Checked where the hook reports it and again
 * where a saved session is read.
 */
export const AGENT_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/;

/** A conversation to resume, as reported by the agent's hook (see src/bun/agent-hooks.ts). */
export interface AgentSession {
	agent: ResumableAgent;
	id: string;
}

/** `value` if it is a resumable session (a saved session file is read back unchecked), else null. */
export function agentSession(value: unknown): AgentSession | null {
	const { agent, id } = (value ?? {}) as { agent?: unknown; id?: unknown };
	return (agent === "claude" || agent === "codex") && typeof id === "string" && AGENT_SESSION_ID.test(id) ? { agent, id } : null;
}

/** The command that resumes `session` in a shell. */
export function resumeCommand(session: AgentSession): string {
	return session.agent === "claude" ? `claude --resume ${session.id}` : `codex resume ${session.id}`;
}

/** An agent's own report of what it is doing: working, waiting for the user, or finished its turn. */
export interface AgentState {
	agent: string;
	state: "running" | "waiting" | "done";
	/** When it entered this state (ms since epoch). */
	since: number;
	/**
	 * One line from the agent's transcript, when it can be read: the tool call
	 * it waits to be allowed, or the first line of its last reply (see src/bun/agent-transcript.ts).
	 */
	detail?: string | null;
	/** True when `detail` is a tool call waiting to be allowed (or a question), not the agent's own words. */
	asking?: boolean;
}

/** Live state of one terminal, pushed over its socket whenever it changes. */
export interface TerminalStatus {
	/** Shell's working directory ("~"-shortened), when it can be determined. */
	cwd: string | null;
	/** The same directory as an absolute path. */
	cwdPath: string | null;
	/** Root for that directory: its git repository, or the directory itself. */
	root: RootInfo | null;
	/** Command running in the foreground, null at the shell prompt. */
	process: string | null;
	/** Coding agent running in this terminal (claude, codex, ...), if any. */
	agent: string | null;
	/** True while the foreground command is producing output. */
	busy: boolean;
	/** What the agent itself last reported through its hooks (see src/bun/agent-hooks.ts), if anything. */
	agentState: AgentState | null;
	/** The conversation the agent in this terminal reported (Claude Code, Codex), until it ends: resumed after a restart (session.resumeAgents). */
	agentSession: AgentSession | null;
	/** TCP ports that processes started from this terminal are listening on. */
	ports: number[];
	/** A Claude Code conversation is known here: the view may show it (GET /api/agent/conversation). */
	conversation?: boolean;
}

/**
 * JSON text frames on a terminal's WebSocket, server -> view. (The shell's
 * output itself travels as binary frames.)
 */
export type TerminalServerMessage =
	| { type: "ready"; backend: string }
	| { type: "exit"; code: number | null }
	/** The shell has exited; told at once, ahead of its last output still on the way (and the "exit" after it). Keys go nowhere now. */
	| { type: "ended" }
	| { type: "error"; message: string }
	| { type: "notify"; title: string; body: string }
	| { type: "status"; status: TerminalStatus }
	/** Output the view did not read in time was dropped (src/bun/terminals.ts deliver): this many bytes are missing here. */
	| { type: "dropped"; bytes: number };

/** JSON text frames on a terminal's WebSocket, view -> server. */
export type TerminalClientMessage =
	| { type: "input"; data: string }
	| { type: "resize"; cols: number; rows: number }
	/** The command that resumes Claude Code's session `id` was just typed (sent by the resume bar). */
	| { type: "resuming"; id: string }
	/** The view has written this many bytes of output into its terminal: the server sends more only as these come back (see terminals.ts). */
	| { type: "ack"; bytes: number }
	/** Smoke runs only: the server treats the socket as full (hold) and keeps at most `limit` bytes of output, or goes back to normal. */
	| { type: "smoke-backlog"; hold: boolean; limit?: number };

export interface GitFileStatus {
	path: string;
	/** M modified, A added, D deleted, R renamed, U conflict, ? untracked. */
	status: "M" | "A" | "D" | "R" | "U" | "?";
	staged: boolean;
}

/** Name of a git status letter, for tooltips. */
export function gitStatusLabel(status: GitFileStatus["status"]): string {
	return { M: "変更", A: "追加", D: "削除", R: "名前変更", U: "競合", "?": "未追跡" }[status];
}

export interface GitStatus {
	repo: boolean;
	branch: string | null;
	/** A digest of where HEAD, the branches, the remote branches and the tags point, null before the first commit: the Graph is read again when it changes (a commit, a push, a fetch). */
	refs?: string | null;
	files: GitFileStatus[];
	/** Lines added / removed against HEAD in tracked files. */
	insertions: number;
	deletions: number;
}

/** A branch, remote branch, tag or HEAD ref decorating a commit. */
export interface GitRef {
	name: string;
	kind: "head" | "branch" | "remote" | "tag";
}

/**
 * Parse git's `%D` decoration list produced with `--decorate=full`.
 * Distinguishes slash-named local branches (`refs/heads/feat/x`) from remotes
 * (`refs/remotes/origin/x`) and drops non-branch namespaces like `refs/stash`
 * or `refs/pull/1/head`.
 */
export function parseGitRefs(raw: string): GitRef[] {
	if (!raw.trim()) return [];
	const refs: GitRef[] = [];
	for (const item of raw.split(",")) {
		const token = item.trim();
		if (!token) continue;
		const headArrow = /^HEAD -> (.+)$/.exec(token);
		if (headArrow) {
			refs.push({ name: headArrow[1]!.replace(/^refs\/heads\//, ""), kind: "head" });
			continue;
		}
		if (token === "HEAD") {
			refs.push({ name: "HEAD", kind: "head" });
			continue;
		}
		if (token.startsWith("tag: ")) {
			refs.push({ name: token.slice(5).replace(/^refs\/tags\//, ""), kind: "tag" });
			continue;
		}
		if (token.startsWith("refs/heads/")) {
			refs.push({ name: token.slice("refs/heads/".length), kind: "branch" });
			continue;
		}
		if (token.startsWith("refs/remotes/")) {
			const name = token.slice("refs/remotes/".length);
			// Skip symbolic remote HEAD pointers such as "origin/HEAD".
			if (/^[^/]+\/HEAD$/.test(name)) continue;
			refs.push({ name, kind: "remote" });
			continue;
		}
		if (token.startsWith("refs/tags/")) {
			refs.push({ name: token.slice("refs/tags/".length), kind: "tag" });
			continue;
		}
		// Ignore any other ref namespace (refs/stash, refs/pull/*/head, refs/notes/*, ...).
		if (token.startsWith("refs/")) continue;
		if (!/\/HEAD$/.test(token)) refs.push({ name: token, kind: "branch" });
	}
	return refs;
}

/** One entry in the repository's commit history (git log). */
export interface GitCommit {
	hash: string;
	shortHash: string;
	parents: string[];
	subject: string;
	author: string;
	/** Commit timestamp in milliseconds since epoch. */
	timestamp: number;
	refs: GitRef[];
}

/** One file changed by a specific commit. */
export interface GitCommitFile {
	path: string;
	status: GitFileStatus["status"];
	oldPath?: string;
}

export interface GitHistory {
	repo: boolean;
	commits: GitCommit[];
	hasMore: boolean;
}

export interface PullRequest {
	number: number;
	state: string;
	url: string;
	title: string;
	draft: boolean;
}

export interface SearchMatch {
	/** 1-based line number. */
	line: number;
	/** 0-based column of the match within the line. */
	column: number;
	length: number;
	/** The line's text, trimmed to a reasonable length around the match. */
	text: string;
	/** Column of the match inside `text`. */
	textColumn: number;
}

export interface SearchResult {
	files: { path: string; matches: SearchMatch[] }[];
	matchCount: number;
	/** True when the result limit was hit, or not every file could be listed (outside a git repository). */
	truncated: boolean;
}

/** Answer of /api/stat. */
export interface FileStat {
	size: number;
	mtimeMs: number;
	/** A folder, not a file. */
	dir: boolean;
}

export type FsOperation =
	| { op: "create-file" | "create-dir" | "trash" | "reveal"; path: string }
	| { op: "move"; path: string; to: string };

export interface TreeEntry {
	name: string;
	/** Path relative to the workspace root, always with forward slashes. */
	path: string;
	dir: boolean;
}

/** Whether the machine is being held awake (src/bun/keep-awake.ts). */
export interface KeepAwake {
	supported: boolean;
	on: boolean;
}

/** CPU (percent of one core) and resident memory (bytes). */
export interface Resources {
	cpu: number;
	memory: number;
}

/** What the open terminals cost, in all and by pane id (src/bun/resources.ts). */
export interface ResourceUsage {
	total: Resources;
	panes: Record<string, Resources>;
}

/** How the folded usage panel shows each service. */
export type UsageCompactStyle = "bar" | "pie";

/** One bar in the usage panel. */
export interface UsageMeter {
	/** The window or quota this measures ("5時間", "プレミアム"). */
	label: string;
	/** 0-100, or null when only an amount is known (no limit to compare with). */
	usedPercent: number | null;
	detail: string;
	/** When the window starts over (ms since epoch), if known. */
	resetsAt: number | null;
}

export interface UsageProvider {
	id: "claude" | "openai" | "copilot" | "antigravity";
	name: string;
	plan: string | null;
	meters: UsageMeter[];
	/** Why there are no meters, or a caveat about them. */
	note: string | null;
	/** Where the meters come from, shown under them (Codex: which app's record, and when). */
	source?: string;
	/** Claude only: the status line hook that reports the plan's limits can be set up from the app. */
	canEnableLimits?: boolean;
}

export interface UsageReport {
	fetchedAt: number;
	providers: UsageProvider[];
}

export interface SmokeReport {
	ok: boolean;
	platform: string;
	ptyBackend: string;
	checks: { name: string; ok: boolean; detail: string }[];
}
