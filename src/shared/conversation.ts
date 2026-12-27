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

export type ConversationItem =
	| { kind: "user"; text: string }
	| { kind: "assistant"; text: string }
	| { kind: "note"; text: string }
	/** `edit`: the change as asked for; the result may bring the file's own patch, which wins. */
	| { kind: "tool"; id: string; name: string; summary: string; input: string; edit?: { file: string; hunks: DiffHunk[] } }
	| { kind: "result"; id: string; ok: boolean; text: string; hunks?: DiffHunk[] };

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

/** What the person sent, as they typed it; null when nothing of it is theirs. */
function userItem(raw: string): ConversationItem | null {
	const text = raw.replace(NOISE, "").trim();
	if (!text) return null;
	if (/^\[Request interrupted by user[^\]]*\]$/.test(text)) return { kind: "note", text: "中断しました" };
	// A slash command arrives wrapped in tags: shown as it was typed.
	const command = /<command-name>\s*\/?([^<]*?)\s*<\/command-name>/.exec(text)?.[1];
	if (command) {
		const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim();
		return { kind: "user", text: `/${command}${args ? ` ${args}` : ""}` };
	}
	const shell = /^<bash-input>([\s\S]*?)<\/bash-input>$/.exec(text)?.[1];
	return { kind: "user", text: cut(shell === undefined ? text : `! ${shell}`) };
}

function resultText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((block) => (fieldsOf(block).type === "image" ? "[画像]" : textOf(fieldsOf(block).text))).join("\n");
}

function itemsOf(entry: Entry): ConversationItem[] {
	// Subagents' lines, bookkeeping, and the summary a compaction leaves.
	if (entry.isSidechain === true || entry.isMeta === true || entry.isCompactSummary === true || entry.isVisibleInTranscriptOnly === true) return [];
	if (entry.type !== "user" && entry.type !== "assistant") return [];
	const content = entry.message?.content;
	const blocks = (typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : []).map(fieldsOf);
	const items: ConversationItem[] = [];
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
	const words = blocks.map((block) => (block.type === "text" ? textOf(block.text) : block.type === "image" ? "[画像]" : "")).filter(Boolean);
	const said = userItem(words.join("\n"));
	if (said) items.push(said);
	return items;
}

/** The transcript's lines as items, oldest first. Lines that are not JSON (a broken one, one half written) are skipped. */
export function parseConversation(lines: string[]): ConversationItem[] {
	return lines.flatMap((line) => {
		try {
			return itemsOf(fieldsOf(JSON.parse(line)) as Entry);
		} catch {
			return [];
		}
	});
}
