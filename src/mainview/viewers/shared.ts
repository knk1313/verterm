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

export function decodeText(bytes: Uint8Array): string | null {
	// A NUL byte in the first chunk means this is not a text file.
	if (bytes.subarray(0, 8192).includes(0)) return null;
	return new TextDecoder("utf-8").decode(bytes);
}
