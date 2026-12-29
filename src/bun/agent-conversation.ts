// The conversation view's side of a session transcript: which one each terminal
// last reported, and reading what was added to it since the view's last look.
// The path comes from the agent's hook (terminal output, see agent-transcript.ts),
// never from the page: the page names a terminal only.

import { realpath } from "node:fs/promises";
import { basename } from "node:path";
import { type ConversationPage, imageOf, readEntries } from "../shared/conversation";
import { openRegular } from "./agent-transcript";

/** At most this much is read at once: a long transcript starts this far from its end. */
const MAX_READ_BYTES = 2 * 1024 * 1024;
/**
 * But for a single line longer than that: a message holds its images. Claude Code shrinks them before it
 * records them (a line of 3 MB is among the longest seen), so this is far from reached.
 */
const MAX_LINE_BYTES = 32 * 1024 * 1024;
/** Where the person's message follows an entry read before, that entry is looked for in the last this many bytes first, then further back. */
const LOOK_BACK_BYTES = 256 * 1024;
/** With fewer items than this at its end, a transcript is read from further back: images may fill that part. */
const MIN_ITEMS = 20;

/** The last trusted transcript of each terminal, by pane id. */
export class Conversations {
	/** `owner`: the terminal that reported it. After a reload a newer terminal holds the same pane id. */
	private paths = new Map<string, { owner: object; path: string }>();

	set(pane: string, owner: object, path: string) {
		this.paths.set(pane, { owner, path });
	}

	forget(pane: string, owner: object) {
		if (this.paths.get(pane)?.owner === owner) this.paths.delete(pane);
	}

	path(pane: string): string | null {
		return this.paths.get(pane)?.path ?? null;
	}
}

const nothing = (): ConversationPage => ({ session: null, cursor: 0, reset: true, items: [] });

type Opened = NonNullable<Awaited<ReturnType<typeof openRegular>>>;

/**
 * Checked when the hook named it (Conversations.set): it is the real path, and must still be. Not checked in
 * full on each look, twice a second: that asks the login shell for a variable while it has not answered.
 */
async function openTrusted(path: string | null): Promise<Opened | null> {
	return path !== null && (await realpath(path)) === path ? openRegular(path) : null;
}

/** What is at byte `from`: `bytes` of it, or as much more as its first whole line takes. */
async function readLines({ file, size }: Opened, from: number, bytes = MAX_READ_BYTES): Promise<Buffer> {
	for (let limit = bytes + 1; ; limit *= 4) {
		const buffer = Buffer.alloc(Math.min(size - from, limit, MAX_LINE_BYTES + 1));
		const { bytesRead } = await file.read(buffer, 0, buffer.length, from);
		const read = buffer.subarray(0, bytesRead);
		if (read.includes(10) || limit > MAX_LINE_BYTES || from + limit >= size) return read;
	}
}

/** The whole lines in `read`, which was read from byte `from`, and the byte each begins at. */
function linesOf(read: Buffer, from: number, begin = 0): { lines: string[]; starts: number[]; end: number } {
	const end = read.lastIndexOf(10) + 1;
	const lines: string[] = [];
	const starts: number[] = [];
	for (let at = begin; at < end; ) {
		const next = read.indexOf(10, at) + 1;
		lines.push(read.toString("utf8", at, next - 1));
		starts.push(from + at);
		at = next;
	}
	return { lines, starts, end };
}

/** The lines before byte `before`, from the first of the entries `ids` on; none if one of them is not found. */
async function linesSince({ file }: Opened, ids: string[], before: number): Promise<{ lines: string[]; starts: number[] }> {
	for (let span = LOOK_BACK_BYTES; ; span = Math.min(span * 8, MAX_LINE_BYTES)) {
		const from = Math.max(0, before - span);
		const buffer = Buffer.alloc(before - from);
		const { bytesRead } = await file.read(buffer, 0, buffer.length, from);
		const read = buffer.subarray(0, bytesRead);
		const first = Math.min(...ids.map((id) => read.indexOf(`"uuid":${JSON.stringify(id)}`)));
		const begin = first < 0 ? -1 : read.lastIndexOf(10, first) + 1;
		if (begin > 0 || (begin === 0 && from === 0)) return linesOf(read, from, begin);
		if (from === 0 || span >= MAX_LINE_BYTES) return { lines: [], starts: [] };
	}
}

/** The image `index` of the message whose line begins at byte `at` of session `session`. */
export async function readConversationImage(path: string | null, session: string | null, at: number, index: number): Promise<{ type: string; bytes: Buffer } | null> {
	try {
		if (path === null || basename(path, ".jsonl") !== session) return null; // another session by now
		const opened = await openTrusted(path);
		if (!opened) return null;
		try {
			if (at >= opened.size) return null;
			const read = await readLines(opened, at);
			const image = imageOf(read.toString("utf8", 0, read.indexOf(10) + 1), index);
			return image && { type: image.type, bytes: Buffer.from(image.data, "base64") };
		} finally {
			await opened.file.close();
		}
	} catch {
		return null; // gone, unreadable
	}
}

/** The items added to the transcript at `path` after byte `after` of session `session` (null: the first look). */
export async function readConversation(path: string | null, after: number, session: string | null): Promise<ConversationPage> {
	try {
		const opened = await openTrusted(path);
		if (!path || !opened) return nothing();
		const { file, size } = opened;
		try {
			const name = basename(path, ".jsonl");
			const reset = session !== name || size < after;
			for (let span = MAX_READ_BYTES; ; span *= 4) {
				const start = reset ? Math.max(0, size - span) : after;
				// Starting mid-file: from one byte earlier, so a line that begins exactly at `start` is kept.
				const from = reset && start > 0 ? start - 1 : start;
				const read = await readLines(opened, from, reset ? span : MAX_READ_BYTES);
				const begin = from < start ? read.indexOf(10) + 1 : 0;
				const more = from + read.length < size;
				const { lines, starts, end } = linesOf(read, from, begin);
				let { items, unknown } = readEntries(lines, starts);
				if (!reset && unknown.length > 0) {
					const known = await linesSince(opened, unknown, after);
					({ items } = readEntries([...known.lines, ...lines], [...known.starts, ...starts], known.lines.length));
				}
				if (reset && start > 0 && items.length < MIN_ITEMS && span < MAX_LINE_BYTES) continue;
				// No line end in a whole chunk (one enormous line): step over it rather than read it forever.
				const cursor = end > 0 ? from + end : more ? from + read.length : start;
				return { session: name, cursor, reset, items, ...(reset && start > 0 ? { truncated: true } : {}), ...(more && cursor > start ? { more: true } : {}) };
			}
		} finally {
			await file.close();
		}
	} catch {
		return nothing(); // gone, unreadable
	}
}
