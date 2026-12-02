// Shape of the verTerm configuration. Defaults live in /verterm.config.ts and can
// be overridden at runtime by ~/.verterm/config.json (no rebuild needed).

import type { ThemeColors } from "./themes";

export interface VertermConfig {
	/** Folder shown in the explorer on launch. null = last opened folder, then home. */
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
	queue: {
		/** Offer the task queue on Claude Code terminals (macOS and Linux). */
		enabled: boolean;
		/** Let an LLM choose each task's model, the context between tasks and a skill, when the task is added. */
		autoJudge: boolean;
		/** The model that judges (an alias or a name `claude --model` takes). */
		judgeModel: string;
		/** The model Claude Code goes back to when the queue is done. */
		defaultModel: TaskModel;
		/** Skills the judge may pick, one per entry: the command to send, then what it is for ("/code-review high：PR を出す前の差分の正しさ"). */
		skills: string[];
		/** Judge prompts typed straight into Claude Code too, and switch its model before they are sent (src/bun/direct-prompt.ts). */
		directJudge: boolean;
		/** Prompts shorter than this (in characters) go through without being judged. */
		directMinChars: number;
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
	| "moveWorkspaceUp"
	| "moveWorkspaceDown"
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
	| "toggleNotifications"
	| "openBrowser"
	| "focusTerminal"
	| "commandPalette"
	| "zoomIn"
	| "zoomOut"
	| "zoomReset"
	| "clearTerminal"
	| "openSettings";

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
export function configOverrides(defaults: unknown, config: unknown): unknown {
	if (defaults !== null && typeof defaults === "object" && !Array.isArray(defaults)) {
		if (config === null || typeof config !== "object" || Array.isArray(config)) return undefined;
		const out: Record<string, unknown> = {};
		for (const [key, base] of Object.entries(defaults)) {
			const value = configOverrides(base, (config as Record<string, unknown>)[key]);
			if (value !== undefined) out[key] = value;
		}
		return Object.keys(out).length > 0 ? out : undefined;
	}
	if (config === undefined || sameJson(config, defaults)) return undefined;
	// A list in the defaults (shortcut chords, excluded names) takes a list only.
	if (Array.isArray(defaults) && !Array.isArray(config)) return undefined;
	if (Array.isArray(config)) return config.every((item) => typeof item === "string") ? config : undefined;
	return config === null || ["string", "number", "boolean"].includes(typeof config) ? config : undefined;
}

/** One tab as remembered between launches. */
export type TabState =
	| {
			kind: "terminal";
			cwd: string | null;
			/** Random id naming the tab's saved text (session.restoreScrollback). Absent in sessions saved before it existed. */
			id?: string;
	  }
	| { kind: "file" | "diff"; path: string }
	| { kind: "browser"; url: string };

/** A pane layout as remembered between launches (mirrors the split tree). */
export type LayoutState =
	| { type: "pane"; tabs: TabState[]; active: number; focused: boolean }
	| { type: "split"; direction: "row" | "column"; ratio: number; a: LayoutState; b: LayoutState };

export interface SessionState {
	version: 1;
	workspaces: { root: string; layout: LayoutState }[];
	active: number;
	sidebarWidth: number | null;
	panelWidth: number | null;
	sidebarHidden: boolean;
	panelHidden: boolean;
}

/** A saved session with its folders already registered as roots. */
export interface RestoredSession extends Omit<SessionState, "workspaces"> {
	workspaces: { root: RootInfo; layout: LayoutState }[];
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
	platform: string;
	ptyBackend: string;
	smoke: boolean;
}

/** The agents whose hooks verTerm can register from its settings (see src/bun/agent-hooks.ts). */
export type HookAgent = "claude" | "codex";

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
	/** Claude Code's session id, from its transcript's file name, when the hook passed the path. */
	sessionId?: string | null;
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
	/** TCP ports that processes started from this terminal are listening on. */
	ports: number[];
}

/**
 * JSON text frames on a terminal's WebSocket, server -> view. (The shell's
 * output itself travels as binary frames.)
 */
export type TerminalServerMessage =
	| { type: "ready"; backend: string }
	| { type: "exit"; code: number | null }
	| { type: "error"; message: string }
	| { type: "notify"; title: string; body: string }
	| { type: "status"; status: TerminalStatus }
	/**
	 * A prompt typed into Claude Code was stopped, and verTerm switched to `model` and sent it again
	 * (src/bun/claude-typing.ts): "unconfirmed" when the status line did not confirm the switch,
	 * "gone" when Claude Code had ended and nothing was typed. `taken`: its hook reported taking the text.
	 */
	| { type: "resent"; outcome: "switched" | "unconfirmed" | "gone"; taken: boolean; model: TaskModel; reason: string }
	/** The task queue's task `id` was typed (`error`: why it was not, or not all of it). */
	| { type: "dispatched"; id: number; switched: boolean; started: boolean; error?: string }
	/** Output the view did not read in time was dropped (src/bun/terminals.ts deliver): this many bytes are missing here. */
	| { type: "dropped"; bytes: number };

/** JSON text frames on a terminal's WebSocket, view -> server. */
export type TerminalClientMessage =
	| { type: "input"; data: string }
	| { type: "resize"; cols: number; rows: number }
	/** The task queue's next task: verTerm types it (src/bun/claude-typing.ts) and answers "dispatched". `/model` only when not on `model` already. */
	| { type: "dispatch"; id: number; context: TaskContext; model: TaskModel; prompt: string }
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
	files: GitFileStatus[];
	/** Lines added / removed against HEAD in tracked files. */
	insertions: number;
	deletions: number;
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

/**
 * The command of a skill entry in the queue's settings: "/code-review high：差分の正しさ"
 * → "/code-review high". Split at a full-width colon, or a colon and a space:
 * a plugin's command has a colon of its own ("/repo-kit:security-audit").
 */
export function skillCommand(entry: string): string {
	const at = entry.search(/：|:\s/);
	return (at < 0 ? entry : entry.slice(0, at)).trim();
}

/** The models a queued task can run on (Claude Code's /model aliases). */
export type TaskModel = "sonnet" | "opus" | "fable";
export const TASK_MODELS: readonly TaskModel[] = ["sonnet", "opus", "fable"];

/** What to do with the conversation before a queued task is sent. */
export type TaskContext = "continue" | "compact" | "clear";
export const TASK_CONTEXTS: readonly TaskContext[] = ["continue", "compact", "clear"];

/** The judge's verdict on one queued task (src/bun/task-judge.ts). */
export interface TaskVerdict {
	model: TaskModel;
	context: TaskContext;
	/** A skill's command from the settings' list, sent before the task; null for none. */
	skill: string | null;
	/** One line each on why, kept so a wrong guess can be traced. */
	reasons: { model: string; context: string; skill: string };
}

/** The model a Claude Code session in a folder reported last (its status line). */
export interface ClaudeModelReport {
	/** As Claude Code names it ("claude-sonnet-5-5"), or null when no report came after `since`. */
	id: string | null;
	displayName: string | null;
	sessionId: string | null;
	/** When the report was written (ms since epoch). */
	at: number | null;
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
	id: "claude" | "openai" | "copilot";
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
