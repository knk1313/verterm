// Pieces shared by the file viewers.

import hljs from "highlight.js/lib/common";
import type { ClientBootstrap } from "../../shared/config";
import type { RootApi } from "../api";
import { h } from "../dom";
import type { TabView } from "../layout";

export interface ViewerContext {
	boot: ClientBootstrap;
	files: RootApi;
	/** Open another file of the same root, optionally at a line. */
	openFile(path: string, line?: number): void;
	/** The tab's title or dirty state changed and its strip must be redrawn. */
	changed(view: TabView): void;
	/** The open tab of a file of the same root, if any. */
	findFile(path: string): TabView | null;
	/**
	 * Paste `text` into the terminal of this workspace that runs an agent, without
	 * submitting it (`at`: where to ask which, if several do). `sent` is called once pasted.
	 */
	sendToAgent(text: string, at: HTMLElement, sent: () => void): void;
	/**
	 * Open a file of the same root next to `anchor` without covering it (or,
	 * with preview.openBeside off, as an ordinary tab); resolves once it is loaded.
	 */
	openBesideOf(path: string, anchor: TabView): Promise<TabView>;
}

/** Tab identity for a file: the same path in two roots is two different tabs. */
export const fileKey = (rootId: string, path: string) => `file:${rootId}:${path}`;

export const escapeHtml = (text: string) =>
	text.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

export function highlight(code: string, language: string): string {
	if (language && hljs.getLanguage(language)) {
		try {
			return hljs.highlight(code, { language, ignoreIllegals: true }).value;
		} catch {
			// fall through to plain text
		}
	}
	return escapeHtml(code);
}

export function errorBox(error: unknown): HTMLElement {
	return h("div.viewer-error", null, `表示できません: ${error instanceof Error ? error.message : String(error)}`);
}

export interface DecodedText {
	text: string;
	/**
	 * "utf-8", the legacy encoding the file turned out to be in, or "unknown":
	 * none of them fits, and the bytes that are not UTF-8 show as U+FFFD (the
	 * original bytes cannot be had back from the text).
	 */
	encoding: string;
	/** The file starts with a UTF-8 byte order mark (not part of `text`). */
	bom: boolean;
}

/** Encodings tried, in order, when a file is not valid UTF-8. */
const LEGACY_ENCODINGS = ["shift_jis", "euc-jp"];

/**
 * Bytes to text. Files that are not valid UTF-8 are tried as Shift_JIS and
 * EUC-JP (still common for Japanese text) before giving up and showing
 * replacement characters. Returns null for binary files.
 */
export function decodeText(bytes: Uint8Array): DecodedText | null {
	// A NUL byte in the first chunk means this is not a text file.
	if (bytes.subarray(0, 8192).includes(0)) return null;
	const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
	for (const encoding of ["utf-8", ...LEGACY_ENCODINGS]) {
		try {
			return { text: new TextDecoder(encoding, { fatal: true }).decode(bytes), encoding, bom: bom && encoding === "utf-8" };
		} catch {
			// not this encoding
		}
	}
	return { text: new TextDecoder("utf-8").decode(bytes), encoding: "unknown", bom };
}
