// A Claude Code conversation as the view shows it, and the reading of its
// transcript's lines into that (src/bun/agent-conversation.ts reads the file).
// Pure: no file access, so the smoke test can give it made-up lines. The format
// is Claude Code's own and may change: an unknown shape is skipped, never thrown on.

/** Tool output, tool input and messages are cut to this many characters. */
export const MAX_TOOL_TEXT = 20_000;
/** At most this many lines of one edit's diff are kept. */
const MAX_HUNK_LINES = 5000;

/** Part of an edit's diff. A start of 0: the line numbers are not known. */
export interface DiffHunk {
	oldStart: number;
	newStart: number;
	/** As in a unified diff: "+", "-" or " " and the line. */
	lines: string[];
}

/** An image in a message: the transcript's line that begins at byte `at`, and which of its images. */
export interface ImageRef {
	at: number;
	index: number;
}

export type ConversationItem =
	/** `at`: the byte its line begins at (also of a "!" command). */
	| { kind: "user"; at: number; text: string; images?: ImageRef[] }
	| { kind: "assistant"; text: string }
	| { kind: "note"; text: string }
	/** A command the person ran with "!", and what it printed (an entry of its own, once it is done). */
	| { kind: "shell"; at: number; command: string }
	| { kind: "output"; text: string }
	/** `edit`: the change as asked for; the result may bring the file's own patch, which wins. */
	| { kind: "tool"; id: string; name: string; summary: string; input: string; edit?: { file: string; hunks: DiffHunk[] } }
	| { kind: "result"; id: string; ok: boolean; text: string; hunks?: DiffHunk[] }
	/** The person took back their message that begins at byte `from`: it and all after it, up to here, are not part of the conversation. */
	| { kind: "rewound"; from: number };

/** One answer of GET /api/agent/conversation. */
export interface ConversationPage {
	/** The session the items belong to; null when no conversation is known for the terminal. */
	session: string | null;
	/** Byte offset after the last whole line read: ask for what comes after it. */
	cursor: number;
	/** Start over: forget what was received before these items. */
	reset: boolean;
	/** The beginning of a long transcript was left out. */
	truncated?: boolean;
	/** There is more to read right away. */
	more?: boolean;
	items: ConversationItem[];
}

type Fields = Record<string, unknown>;
type Entry = Fields & { message?: { content?: unknown }; toolUseResult?: unknown };
/** An item as read from one entry, whose place in the file is added after. */
type ReadItem = Exclude<ConversationItem, { at: number }> | Omit<Extract<ConversationItem, { kind: "user" }>, "at"> | Omit<Extract<ConversationItem, { kind: "shell" }>, "at">;

const fieldsOf = (value: unknown): Fields => (value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : {});
const textOf = (value: unknown) => (typeof value === "string" ? value : "");
const cut = (text: string) => (text.length > MAX_TOOL_TEXT ? `${text.slice(0, MAX_TOOL_TEXT)}\n…（長いため省略しました）` : text);

function summaryOf(name: string, input: Fields): string {
	let text = "";
	if (name === "AskUserQuestion" && Array.isArray(input.questions)) text = textOf(fieldsOf(input.questions[0]).question);
	for (const key of ["command", "file_path", "notebook_path", "path", "url", "pattern", "query", "description"]) {
		if (text) break;
		const value = textOf(input[key]).trim();
		text = key.endsWith("path") ? (value.split("/").pop() ?? "") : value;
	}
	return text.replace(/\s+/g, " ").trim().slice(0, 200);
}

const split = (text: string) => (text === "" ? [] : text.replace(/\n$/, "").split("\n"));

/** The change from `before` to `after`: the lines they share at both ends as context, the rest removed and added. */
function hunkOf(before: string, after: string): DiffHunk {
	const a = split(before);
	const b = split(after);
	let head = 0;
	while (head < a.length && head < b.length && a[head] === b[head]) head++;
	let tail = 0;
	while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
	const lines = [
		...a.slice(Math.max(0, head - 3), head).map((line) => ` ${line}`),
		...a.slice(head, a.length - tail).map((line) => `-${line}`),
		...b.slice(head, b.length - tail).map((line) => `+${line}`),
		...a.slice(a.length - tail, a.length - tail + 3).map((line) => ` ${line}`),
	];
	return { oldStart: 0, newStart: 0, lines: lines.slice(0, MAX_HUNK_LINES) };
}

/** What an Edit, MultiEdit or Write asks to change, or undefined for any other tool. */
function editOf(name: string, input: Fields): { file: string; hunks: DiffHunk[] } | undefined {
	const file = textOf(input.file_path);
	if (!file) return undefined;
	if (name === "Write") return { file, hunks: [hunkOf("", textOf(input.content))] };
	if (name === "Edit") return { file, hunks: [hunkOf(textOf(input.old_string), textOf(input.new_string))] };
	if (name !== "MultiEdit" || !Array.isArray(input.edits)) return undefined;
	return { file, hunks: input.edits.map((edit) => hunkOf(textOf(fieldsOf(edit).old_string), textOf(fieldsOf(edit).new_string))) };
}

/** The file's own patch (toolUseResult.structuredPatch), if there is a usable one. */
function patchOf(result: unknown): DiffHunk[] | undefined {
	const patch = fieldsOf(result).structuredPatch;
	if (!Array.isArray(patch) || patch.length === 0) return undefined;
	let room = MAX_HUNK_LINES;
	const hunks: DiffHunk[] = [];
	for (const each of patch) {
		const { oldStart, newStart, lines } = fieldsOf(each);
		if (!Array.isArray(lines) || room <= 0) continue;
		const kept = lines.filter((line): line is string => typeof line === "string").slice(0, room);
		room -= kept.length;
		hunks.push({ oldStart: Number(oldStart) || 0, newStart: Number(newStart) || 0, lines: kept });
	}
	return hunks.length > 0 ? hunks : undefined;
}

/** Text Claude Code puts into user entries that the person did not write. */
const NOISE = /<(system-reminder|local-command-stdout|local-command-stderr|local-command-caveat|task-notification|user-memory-input|user-prompt-submit-hook|bash-stdout|bash-stderr)>[\s\S]*?<\/\1>/g;

/** Terminal colours and the like: the output is shown as plain text. */
const ESCAPES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

/**
 * What a "!" command printed, as it was before Claude Code recorded it between its tags: "<", ">" and "&" are written
 * as entities there; in the beginning kept of a long output, a backslash stands inside each angle bracket, with a note that says so.
 */
function printed(recorded: string): string {
	const long = /^\s*<persisted-output>\n?([\s\S]*?)\n?<\/persisted-output>\s*$/.exec(recorded)?.[1];
	if (long === undefined) return recorded.replace(/&(lt|gt|amp);/g, (_, name: string) => (name === "lt" ? "<" : name === "gt" ? ">" : "&"));
	const plain = long.replace(/\n?The backslash after each opening angle bracket [^\n]*$/, "");
	return plain === long ? long : plain.replace(/<\\/g, "<").replace(/\\>/g, ">");
}

/** The output of a "!" command, which has an entry of its own; null for any other text. */
function outputItem(raw: string): ReadItem | null {
	const [, out, err] = /^\s*<bash-stdout>([\s\S]*?)<\/bash-stdout>(?:\s*<bash-stderr>([\s\S]*)<\/bash-stderr>)?\s*$/.exec(raw) ?? [];
	if (out === undefined) return null;
	const text = [out, err ?? ""].map((part) => printed(part).replace(ESCAPES, "").trimEnd()).filter(Boolean).join("\n");
	return { kind: "output", text: text ? cut(text) : "（出力なし）" };
}

/** What the person sent, as they typed it; null when nothing of it is theirs. */
function userItem(raw: string): ReadItem | null {
	const text = raw.replace(NOISE, "").replace(/<\/?pasted_content\b[^>]*>\n?/g, "").trim();
	if (!text) return null;
	if (/^\[Request interrupted by user[^\]]*\]$/.test(text)) return { kind: "note", text: "中断しました" };
	// A slash command arrives wrapped in tags: shown as it was typed.
	const command = /<command-name>\s*\/?([^<]*?)\s*<\/command-name>/.exec(text)?.[1];
	if (command) {
		const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim();
		return { kind: "user", text: `/${command}${args ? ` ${args}` : ""}` };
	}
	const shell = /^<bash-input>([\s\S]*?)<\/bash-input>$/.exec(text)?.[1];
	return shell === undefined ? { kind: "user", text: cut(text) } : { kind: "shell", command: cut(shell.trim()) };
}

function resultText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((block) => (fieldsOf(block).type === "image" ? "[画像]" : textOf(fieldsOf(block).text))).join("\n");
}

/** A message sent while Claude Code worked is recorded as an attachment: read as the entry it would have been. */
function sentMeanwhile(entry: Entry): Entry {
	const queued = fieldsOf(entry.attachment);
	if (entry.type !== "attachment" || queued.type !== "queued_command" || queued.commandMode !== "prompt" || queued.isMeta === true) return entry;
	// Other agents' messages come the same way.
	if (queued.origin && fieldsOf(queued.origin).kind !== "human") return entry;
	return { ...entry, type: "user", message: { content: queued.prompt } };
}

const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

/** The image `index` of the message on a transcript's line, in base64; null if there is none. */
export function imageOf(line: string, index: number): { type: string; data: string } | null {
	try {
		const content = sentMeanwhile(fieldsOf(JSON.parse(line)) as Entry).message?.content;
		if (!Array.isArray(content)) return null;
		const source = fieldsOf(content.map(fieldsOf).filter((block) => block.type === "image")[index]?.source);
		const type = textOf(source.media_type);
		return source.type === "base64" && IMAGE_TYPES.includes(type) && typeof source.data === "string" ? { type, data: source.data } : null;
	} catch {
		return null;
	}
}

function itemsOf(raw: Entry, at: number): ReadItem[] {
	const entry = sentMeanwhile(raw);
	// Subagents' lines, bookkeeping, and the summary a compaction leaves.
	if (entry.isSidechain === true || entry.isMeta === true || entry.isCompactSummary === true || entry.isVisibleInTranscriptOnly === true) return [];
	if (entry.type !== "user" && entry.type !== "assistant") return [];
	const content = entry.message?.content;
	const blocks = (typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : []).map(fieldsOf);
	const items: ReadItem[] = [];
	if (entry.type === "assistant") {
		for (const block of blocks) {
			if (block.type === "text" && textOf(block.text).trim()) items.push({ kind: "assistant", text: textOf(block.text) });
			if (block.type !== "tool_use" || typeof block.id !== "string" || typeof block.name !== "string") continue;
			const input = fieldsOf(block.input);
			const edit = editOf(block.name, input);
			const shown = edit ? edit.file : typeof input.command === "string" ? input.command : JSON.stringify(input, null, 2);
			items.push({ kind: "tool", id: block.id, name: block.name, summary: summaryOf(block.name, input), input: cut(shown), ...(edit ? { edit } : {}) });
		}
		return items;
	}
	const results = blocks.filter((block) => block.type === "tool_result" && typeof block.tool_use_id === "string");
	for (const block of results) {
		const ok = block.is_error !== true;
		// The entry has one toolUseResult: only a lone result can be told it is its own.
		const hunks = ok && results.length === 1 ? patchOf(entry.toolUseResult) : undefined;
		items.push({ kind: "result", id: block.tool_use_id as string, ok, text: cut(resultText(block.content)), ...(hunks ? { hunks } : {}) });
	}
	const written = blocks.map((block) => (block.type === "text" ? textOf(block.text) : "")).filter(Boolean).join("\n");
	const images = blocks.filter((block) => block.type === "image").map((_, index) => ({ at, index }));
	// Claude Code names each image in the text ("[Image #1]"). The names at the ends say nothing the images
	// shown do not; one within a sentence is part of it.
	const words = images.length > 0 ? written.replace(/^(?:\s*\[Image #\d+\])+\s*|\s*(?:\[Image #\d+\]\s*)+$/g, "") : written;
	// A command and its output may share an entry.
	const [, input, output] = /^\s*(<bash-input>[\s\S]*?<\/bash-input>)\s*(<bash-stdout>[\s\S]*)$/.exec(written) ?? [];
	if (input && output) return [...items, userItem(input), outputItem(output)].filter((item) => item !== null);
	const said = outputItem(written) ?? userItem(words);
	if (images.length > 0 && (!said || said.kind === "user")) items.push({ kind: "user", text: said?.text ?? "", images });
	else if (said) items.push(said);
	return items;
}

export interface ParsedConversation {
	items: ConversationItem[];
	/** Entries the person's messages follow that are not among the lines: before them, if anywhere. */
	unknown: string[];
}

/**
 * The transcript's lines as items, oldest first. Lines that are not JSON (a broken one, one half written) are
 * skipped. `starts`: the byte each line begins at. The first `known` lines were read before: they give no items.
 *
 * The file is only ever added to. A message taken back (stopped before any reply and written anew, or the
 * conversation rewound to before it) stays in it, and the next one names as its parent the entry before the one
 * taken back: whatever the person sent after that parent is no longer part of the conversation.
 */
export function readEntries(lines: string[], starts: number[] = [], known = 0): ParsedConversation {
	let items: ConversationItem[] = [];
	const unknown: string[] = [];
	/** The line of each entry, by its id. */
	const places = new Map<string, number>();
	/** The lines that hold something the person sent, without those taken back. */
	let sent: number[] = [];
	for (const [index, line] of lines.entries()) {
		let entry: Entry;
		let read: ReadItem[];
		const at = starts[index] ?? 0;
		try {
			entry = fieldsOf(JSON.parse(line)) as Entry;
			read = itemsOf(entry, at);
		} catch {
			continue;
		}
		const { parentUuid: parent } = entry;
		// Only the person's own turn says so (a command of Claude Code's begins with a line of its own, a "meta" one).
		// Results of calls made at once have an earlier parent too, and one of an old turn may come late.
		if (entry.type === "user" && entry.isSidechain !== true && entry.isCompactSummary !== true && !read.some((item) => item.kind === "result" || item.kind === "note" || item.kind === "output")) {
			const after = typeof parent === "string" ? places.get(parent) : parent === null ? -1 : undefined;
			if (after === undefined && typeof parent === "string") unknown.push(parent);
			const back = after === undefined ? undefined : sent.find((each) => each > after);
			if (parent === null) {
				// The first message of all, written anew: what was before these lines goes too.
				sent = [];
				items = (starts[0] ?? 0) > 0 ? [{ kind: "rewound", from: 0 }] : [];
			} else if (back !== undefined) {
				const from = starts[back] ?? 0;
				sent = sent.filter((each) => each < back);
				items = back < known ? [{ kind: "rewound", from }] : items.slice(0, items.findIndex((item) => "at" in item && item.at >= from));
			}
		}
		if (typeof entry.uuid === "string") places.set(entry.uuid, index);
		if (read.some((item) => item.kind === "user" || item.kind === "shell")) sent.push(index);
		if (index >= known) items.push(...read.map((item) => (item.kind === "user" || item.kind === "shell" ? { ...item, at } : item)));
	}
	return { items, unknown };
}

export const parseConversation = (lines: string[], starts: number[] = []): ConversationItem[] => readEntries(lines, starts).items;
