// The conversation view's side of a session transcript: which one each terminal
// last reported, and reading what was added to it since the view's last look.
// The path comes from the agent's hook (terminal output, see agent-transcript.ts),
// never from the page: the page names a terminal only.

import { realpath } from "node:fs/promises";
import { basename } from "node:path";
import { type ConversationPage, parseConversation } from "../shared/conversation";
import { openRegular } from "./agent-transcript";

/** At most this much is read at once: a long transcript starts this far from its end. */
const MAX_READ_BYTES = 2 * 1024 * 1024;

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

/** The items added to the transcript at `path` after byte `after` of session `session` (null: the first look). */
export async function readConversation(path: string | null, after: number, session: string | null): Promise<ConversationPage> {
	try {
		// Checked when the hook named it (Conversations.set): it is the real path, and must still be. Not checked in
		// full on each look, once a second: that asks the login shell for a variable while it has not answered.
		const trusted = path !== null && (await realpath(path)) === path ? path : null;
		const opened = trusted ? await openRegular(trusted) : null;
		if (!trusted || !opened) return nothing();
		const { file, size } = opened;
		try {
			const name = basename(trusted, ".jsonl");
			const reset = session !== name || size < after;
			const start = reset ? Math.max(0, size - MAX_READ_BYTES) : after;
			// Starting mid-file: from one byte earlier, so a line that begins exactly at `start` is kept.
			const from = reset && start > 0 ? start - 1 : start;
			const buffer = Buffer.alloc(Math.min(size - from, MAX_READ_BYTES + 1));
			const { bytesRead } = await file.read(buffer, 0, buffer.length, from);
			const read = buffer.subarray(0, bytesRead);
			const begin = from < start ? read.indexOf(10) + 1 : 0;
			const end = read.lastIndexOf(10) + 1;
			const more = from + read.length < size;
			const items = end > begin ? parseConversation(read.toString("utf8", begin, end).split("\n")) : [];
			// No line end in a whole chunk (one enormous line): step over it rather than read it forever.
			const cursor = end > 0 ? from + end : more ? from + read.length : start;
			return { session: name, cursor, reset, items, ...(reset && start > 0 ? { truncated: true } : {}), ...(more && cursor > start ? { more: true } : {}) };
		} finally {
			await file.close();
		}
	} catch {
		return nothing(); // gone, unreadable
	}
}
