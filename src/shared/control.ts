// What the `verterm` command (src/bun/control.ts) asks of the app, and what it
// gets back. The server checks the request's shape; the view carries it out
// (src/mainview/control.ts) and answers.

/** A terminal tab: its random id (the same as its saved text's, src/bun/scrollback.ts). */
export const PANE_ID = /^[0-9a-f]{32}$/;
/** A status key: a short word, so that a script can set and clear its own line. */
export const STATUS_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
/** Status lines a workspace keeps; more are refused. */
export const MAX_STATUSES = 8;
/** Characters a status line, a notice's title or body may have. */
export const MAX_STATUS_TEXT = 120;
export const MAX_NOTICE_TEXT = 500;
/** Characters `send` may type at once. */
export const MAX_SEND_TEXT = 16_000;

/** Keys `send-key` knows, and what each sends. */
export const KEYS: Record<string, string> = {
	enter: "\r",
	tab: "\t",
	escape: "\x1b",
	backspace: "\x7f",
	up: "\x1b[A",
	down: "\x1b[B",
	right: "\x1b[C",
	left: "\x1b[D",
	"ctrl-c": "\x03",
	"ctrl-d": "\x04",
	"ctrl-z": "\x1a",
	"ctrl-l": "\x0c",
};

export type ControlRequest =
	| { op: "list" }
	| { op: "split"; pane: string | null; direction: "right" | "down"; command: string | null }
	| { op: "send"; pane: string | null; text: string }
	| { op: "send-key"; pane: string | null; key: string }
	| { op: "notify"; pane: string | null; title: string; body: string }
	| { op: "status-set"; pane: string | null; key: string; text: string }
	| { op: "status-clear"; pane: string | null; key: string }
	// Child agents (src/mainview/tasks.ts); the pane is the parent's. `prompt`: the file with the instructions.
	| { op: "task-start"; pane: string | null; branch: string; base: string | null; title: string | null; prompt: string }
	| { op: "task-list"; pane: string | null }
	| { op: "task-take"; pane: string | null }
	| { op: "task-send"; pane: string | null; branch: string; text: string };

/** Where a child agent is: "waiting" for the user's answer, "failed" before its agent started, "ended" when the agent quit. */
export type TaskPhase = "starting" | "running" | "waiting" | "done" | "failed" | "ended" | "closed";

export interface ControlTask {
	branch: string;
	title: string;
	/** The branch it was started from. */
	base: string;
	folder: string;
	phase: TaskPhase;
	/** What it asks, or the end of its screen when it failed. */
	detail: string | null;
	/** What its agent said last, once it is done (task-take only). */
	reply: string | null;
}

export interface ControlPane {
	id: string;
	title: string;
	/** The shell's directory, as it last reported it; null before it did. */
	cwd: string | null;
	/** The tab shown in the focused pane of its workspace. */
	focused: boolean;
}

export interface ControlWorkspace {
	index: number;
	name: string;
	path: string;
	/** The workspace on screen. */
	current: boolean;
	panes: ControlPane[];
	status: Record<string, string>;
}

export type ControlResult = { workspaces: ControlWorkspace[] } | { pane: string } | { tasks: ControlTask[]; working?: number } | Record<string, never>;

export type ControlReply = { ok: true; result: ControlResult } | { ok: false; error: string };

/** One line with no control or invisible characters: a status or a title shows what it says. */
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
/**
 * The invisible characters that are part of writing, where they are part of it: a
 * subdivision flag's tags (🏴 + tags + cancel tag), ZWJ between emoji ("🧑‍💻"), and
 * ZWJ / ZWNJ between letters of the scripts that use them (Arabic and Indic). Anywhere
 * else (between Latin letters, say) they could carry text or bits that are not seen,
 * so they are refused as before.
 */
// Only the three there are (England, Scotland, Wales: "gbeng", "gbsct", "gbwls"), not any tag-encoded ASCII behind a 🏴.
const FLAG_TAGS = /\u{1F3F4}\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073})\u{E007F}/gu;
// No lookbehind: JavaScriptCore (the macOS view) does not match one before an emoji outside the BMP. The
// character before is taken along and put back ("$1"); the one after is only looked at, so "👨‍👩‍👧" joins up.
const EMOJI_JOINER = /(\p{Extended_Pictographic}[\u{FE0F}\u{1F3FB}-\u{1F3FF}]?)\u200D(?=\p{Extended_Pictographic})/gu;
const JOINING_SCRIPTS = "\\p{sc=Arab}\\p{sc=Syrc}\\p{sc=Deva}\\p{sc=Beng}\\p{sc=Guru}\\p{sc=Gujr}\\p{sc=Orya}\\p{sc=Taml}\\p{sc=Telu}\\p{sc=Knda}\\p{sc=Mlym}\\p{sc=Sinh}";
const SCRIPT_JOINER = new RegExp(`([${JOINING_SCRIPTS}])[\\u200C\\u200D](?=[${JOINING_SCRIPTS}])`, "gu");
const oneLine = (value: string) => !CONTROL.test(value.replace(FLAG_TAGS, "\u{1F3F4}").replace(EMOJI_JOINER, "$1").replace(SCRIPT_JOINER, "$1"));

const text = (value: unknown, max: number, single: boolean): string | null =>
	typeof value === "string" && value.length <= max && (!single || oneLine(value)) ? value : null;

/** `body` as one of the requests above, or why it is not one. */
export function parseControlRequest(body: unknown): ControlRequest | string {
	if (!body || typeof body !== "object") return "the request is not a JSON object";
	const input = body as Record<string, unknown>;
	const pane = input.pane === undefined || input.pane === null ? null : typeof input.pane === "string" && PANE_ID.test(input.pane) ? input.pane : undefined;
	if (pane === undefined) return "bad pane id";
	switch (input.op) {
		case "list":
			return { op: "list" };
		case "split": {
			if (input.direction !== "right" && input.direction !== "down") return "direction must be right or down";
			const command = input.command === undefined || input.command === null ? null : text(input.command, MAX_SEND_TEXT, true);
			if (command === null && input.command !== undefined && input.command !== null) {
				return typeof input.command === "string" && input.command.length > MAX_SEND_TEXT
					? `command too long (up to ${MAX_SEND_TEXT} characters)`
					: "bad command (one line, no control characters)";
			}
			return { op: "split", pane, direction: input.direction, command };
		}
		case "send": {
			const sent = text(input.text, MAX_SEND_TEXT, false);
			if (sent === null || sent === "") return `text must be 1 to ${MAX_SEND_TEXT} characters`;
			return { op: "send", pane, text: sent };
		}
		case "send-key": {
			if (typeof input.key !== "string" || !Object.hasOwn(KEYS, input.key)) return `unknown key (one of ${Object.keys(KEYS).join(", ")})`;
			return { op: "send-key", pane, key: input.key };
		}
		case "notify": {
			const title = text(input.title ?? "", MAX_NOTICE_TEXT, true);
			const bodyText = text(input.body ?? "", MAX_NOTICE_TEXT, true);
			if (title === null || bodyText === null || (title === "" && bodyText === "")) return `title and body: one line each without control characters, up to ${MAX_NOTICE_TEXT} characters, not both empty`;
			return { op: "notify", pane, title, body: bodyText };
		}
		case "status-set":
		case "status-clear": {
			if (typeof input.key !== "string" || !STATUS_KEY.test(input.key)) return "bad status key (letters, digits, . _ -; up to 32)";
			if (input.op === "status-clear") return { op: "status-clear", pane, key: input.key };
			const line = text(input.text, MAX_STATUS_TEXT, true);
			if (line === null || line === "") return `status text: one line without control characters, 1 to ${MAX_STATUS_TEXT} characters`;
			return { op: "status-set", pane, key: input.key, text: line };
		}
		case "task-list":
			return { op: "task-list", pane };
		case "task-take":
			return { op: "task-take", pane };
		case "task-start":
		case "task-send": {
			const branch = text(input.branch, MAX_STATUS_TEXT, true);
			if (!branch) return `branch: one line without control characters, 1 to ${MAX_STATUS_TEXT} characters`;
			if (input.op === "task-send") {
				const message = text(input.text, MAX_SEND_TEXT, false);
				return message?.trim() ? { op: "task-send", pane, branch, text: message } : `text must be 1 to ${MAX_SEND_TEXT} characters`;
			}
			const base = text(input.base ?? "", MAX_STATUS_TEXT, true);
			const title = text(input.title ?? "", MAX_STATUS_TEXT, true);
			const prompt = text(input.prompt, MAX_NOTICE_TEXT, true);
			if (base === null || title === null) return `base and title: one line without control characters, up to ${MAX_STATUS_TEXT} characters`;
			if (!prompt) return "bad prompt file";
			return { op: "task-start", pane, branch, base: base || null, title: title.trim() || null, prompt };
		}
		default:
			return "unknown op";
	}
}
