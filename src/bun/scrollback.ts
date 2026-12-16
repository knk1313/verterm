// Terminal text kept between launches (session.restoreScrollback, off by
// default): one plain-text file per terminal tab in ~/.verterm/scrollback/,
// named after the tab's random id.
//
// Terminal output can hold secrets (tokens, passwords echoed by a script), so:
//   - the folder is owner-only (0700) and each file owner-only (0600). On
//     Windows the modes do nothing; the files are protected by the ACL of the
//     user's profile folder instead (see docs/platforms.md).
//   - turning the option off (or session.restore) deletes the whole folder,
//     closing a tab deletes its file, and a launch deletes the files of tabs
//     the saved session no longer has.
//   - only plain text is kept: no colours, no escape sequences.
// Smoke runs use a scratch folder of their own, removed when they exit.

import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_SCROLLBACK_LINES, type SessionState, type VertermConfig } from "../shared/config";

/** A tab's id: 32 hex digits from crypto.randomUUID (nothing else can name a file). */
const ID = /^[0-9a-f]{32}$/;
/** Characters kept per tab: a few very long lines must not make a huge file. */
const MAX_CHARS = 2_000_000;

export const isScrollbackId = (id: unknown): id is string => typeof id === "string" && ID.test(id);

/** Saving is on only while the layout itself is restored too. */
export const scrollbackEnabled = (config: VertermConfig) => config.session.restore && config.session.restoreScrollback;

/** The last `lines` lines of `text` (at most MAX_SCROLLBACK_LINES), and at most MAX_CHARS characters. */
export function capScrollback(text: string, lines: number): string {
	const limit = Math.max(1, Math.min(MAX_SCROLLBACK_LINES, Math.floor(lines) || 1));
	const kept = text.split("\n").slice(-limit).join("\n");
	return kept.length > MAX_CHARS ? kept.slice(-MAX_CHARS) : kept;
}

/** The terminal ids a saved session (or layout) refers to. */
export function scrollbackIds(session: SessionState | null): Set<string> {
	const ids = new Set<string>();
	const walk = (layout: SessionState["workspaces"][number]["layout"]) => {
		if (layout.type === "split") {
			walk(layout.a);
			walk(layout.b);
			return;
		}
		for (const tab of layout.tabs) if (tab.kind === "terminal" && isScrollbackId(tab.id)) ids.add(tab.id);
	};
	// Every group's terminals: the one on screen is in `layout`, and again in `groups` with the rest.
	for (const workspace of session?.workspaces ?? []) {
		walk(workspace.layout);
		for (const group of Array.isArray(workspace.groups) ? workspace.groups : []) if (group?.layout) walk(group.layout);
	}
	return ids;
}

/**
 * At launch: with the option off nothing may stay behind (also when
 * config.json was edited by hand); with it on, only the tabs of the saved
 * session are wanted (the rest were closed).
 */
export function tidyScrollback(store: ScrollbackStore, config: VertermConfig, session: SessionState | null) {
	if (scrollbackEnabled(config)) store.prune(scrollbackIds(session));
	else store.clear();
}

export class ScrollbackStore {
	constructor(readonly dir: string) {}

	private file(id: string): string | null {
		return isScrollbackId(id) ? join(this.dir, `${id}.txt`) : null;
	}

	/** The saved text of a tab and when it was saved, or null. */
	read(id: string): { text: string; savedAt: number } | null {
		const path = this.file(id);
		if (!path) return null;
		try {
			return { text: readFileSync(path, "utf8"), savedAt: statSync(path).mtimeMs };
		} catch {
			return null;
		}
	}

	/** Replace a tab's saved text, owner-only, without ever leaving it half-written. */
	write(id: string, text: string) {
		const path = this.file(id);
		if (!path) throw new Error("bad scrollback id");
		mkdirSync(this.dir, { recursive: true, mode: 0o700 });
		// mkdirSync's mode applies only to a folder it creates (and is masked by the umask).
		if (process.platform !== "win32") chmodSync(this.dir, 0o700);
		const temp = `${path}.${process.pid}.tmp`;
		try {
			// `mode` applies when the file is created; the temp file is always new.
			writeFileSync(temp, text, { mode: 0o600 });
			renameSync(temp, path);
		} catch (error) {
			rmSync(temp, { force: true });
			throw error;
		}
	}

	delete(id: string) {
		const path = this.file(id);
		if (path) rmSync(path, { force: true });
	}

	/** Delete everything saved (the option was turned off). */
	clear() {
		rmSync(this.dir, { recursive: true, force: true });
	}

	/** The folder's and files' permission bits (for the smoke test). */
	inspect(): { dirMode: number | null; files: { id: string; mode: number }[] } {
		if (!existsSync(this.dir)) return { dirMode: null, files: [] };
		const files = readdirSync(this.dir).map((name) => ({ id: name.replace(/\.txt$/, ""), mode: statSync(join(this.dir, name)).mode & 0o777 }));
		return { dirMode: statSync(this.dir).mode & 0o777, files };
	}

	/** Delete the files of tabs not in `keep` (closed while the app was not running to see it, or left over). */
	prune(keep: Set<string>) {
		if (!existsSync(this.dir)) return;
		for (const name of readdirSync(this.dir)) {
			const id = name.endsWith(".txt") ? name.slice(0, -4) : "";
			if (!keep.has(id)) rmSync(join(this.dir, name), { recursive: true, force: true });
		}
	}
}
