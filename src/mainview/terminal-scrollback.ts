// A terminal's text kept between launches (session.restoreScrollback): read
// from the normal screen as plain text, and written back into the same tab
// between two dim marker lines, so it is not taken for live output.
//
// Plain text only: colours and other attributes are not kept.

import type { Terminal } from "ghostty-web";
import { MAX_SCROLLBACK_LINES } from "../shared/config";

const FOOTER = "── ここまで前回のセッション ──";
/** The marker lines, also when they come back inside text saved again later. */
const MARKER = /^── (前回のセッション（.*）|ここまで前回のセッション) ──$/;

const header = (savedAt: number | null) => {
	const when = savedAt ? new Date(savedAt).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
	return `── 前回のセッション（${when ? `${when} に保存` : "保存した時刻は不明"}） ──`;
};

const dim = (line: string) => `\x1b[2m${line}\x1b[0m`;

/**
 * One row as text. A wide (Japanese) character fills two cells and ghostty-web
 * hands back the second as a cell of its own (a space when copied), so the
 * cell after a wide one is skipped. An empty cell in the middle of a row is a space.
 */
function rowText(line: { length: number; getCell(x: number): { getChars(): string; getWidth(): number } | undefined }): string {
	let text = "";
	for (let x = 0; x < line.length; x++) {
		const cell = line.getCell(x);
		if (!cell) break;
		text += cell.getChars() || " ";
		if (cell.getWidth() === 2) x++;
	}
	return text.trimEnd();
}

/**
 * The last `maxLines` lines of the normal screen (scrollback and screen), with
 * the empty rows below the last output left out. null while a full-screen
 * program (vim, less) has the alternate screen: ghostty-web then hands back
 * that screen's rows in place of the normal one's, so nothing is read.
 * Each row is one line: rows a long line was wrapped into are not joined.
 */
export function readNormalScreen(term: Terminal, maxLines: number): string | null {
	if (term.buffer.active.type === "alternate") return null;
	const buffer = term.buffer.normal;
	const limit = Math.max(1, Math.min(MAX_SCROLLBACK_LINES, Math.floor(maxLines)));
	// A screenful more than asked for: the empty rows at the bottom are dropped.
	const start = Math.max(0, buffer.length - limit - term.rows);
	const lines: string[] = [];
	for (let y = start; y < buffer.length; y++) {
		const line = buffer.getLine(y);
		lines.push(line ? rowText(line) : "");
	}
	while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	return lines.slice(-limit).join("\n");
}

/**
 * What to write into a terminal to show text kept from the previous run:
 * the text between two dim marker lines. Control characters are dropped, so
 * a file edited by hand cannot send escape sequences to the terminal.
 */
export function restoredScrollback(text: string, savedAt: number | null): string {
	const lines = text
		.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "")
		.split("\n")
		.map((line) => (MARKER.test(line) ? dim(line) : line));
	return `${[dim(header(savedAt)), ...lines, dim(FOOTER)].join("\r\n")}\r\n`;
}
