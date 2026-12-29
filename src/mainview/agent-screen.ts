// What Claude Code shows at the bottom of its terminal: its box to type in, or
// a question with numbered answers. Its hooks tell of a permission prompt only
// seconds after it appeared, and nothing tells that it was answered until the
// allowed tool is done; the screen says both at once.

import type { Terminal } from "ghostty-web";
import type { WasmScreen } from "./terminal-render";

/** "box": it takes a message now. "question": it waits for an answer. null: neither is recognised. */
export type AgentScreen = "box" | "question" | null;

/** The box's rule over a text too tall for it, which is scrolled: "─── ↑ 29 more ───". */
const SCROLLED = /^\s*[─━]{2,}\s*↑ ?\d+ ?more/;
const isRule = (line: string | undefined) => line !== undefined && (/^\s*[─━]{10,}/.test(line) || SCROLLED.test(line));

/** The first line of the box: "❯" ("!" for a shell command) straight under a rule, with another rule below; -1 without a box. */
const boxLine = (lines: string[]) =>
	lines.findLastIndex((line, index) => (SCROLLED.test(lines[index - 1] ?? "") || (/^\s*[❯!]/.test(line) && isRule(lines[index - 1]))) && lines.slice(index + 1).some(isRule));

/** What Claude Code's box holds, as the screen shows it (wrapped, or shortened when long), a shell command with its "!"; null without a box. */
export function boxText(lines: string[]): string | null {
	const at = boxLine(lines);
	if (at < 0) return null;
	const end = lines.findIndex((line, index) => index > at && isRule(line));
	return lines.slice(at, end).join("\n").replace(/^\s*(?:❯|(!))\s?/, "$1");
}

/** Without a box, the last "❯" on the screen is the cursor on one of the answers. */
export function readAgentScreen(lines: string[]): AgentScreen {
	const box = boxLine(lines);
	const at = box >= 0 ? box : lines.findLastIndex((line) => /^\s*❯/.test(line));
	if (at < 0) return null;
	if (box >= 0) {
		// With something half-written in the box, a question is put above it and waits for the box to be emptied.
		return lines.slice(Math.max(0, at - 12), at).some((line) => /clear your message to answer/i.test(line)) ? "question" : "box";
	}
	// Its view of the whole transcript has no box: a message sent earlier is the last "❯" there.
	if (lines.slice(at).some((line) => /detailed transcript/i.test(line))) return null;
	// Another answer stands near (its text may wrap): a message that begins with "1." has none.
	const answers = lines.slice(Math.max(0, at - 4), at + 5).filter((line) => /^\s*\d+\.\s*\S/.test(line));
	return /^\s*❯\s*\d+\.\s*\S/.test(lines[at]!) && answers.length > 0 ? "question" : null;
}

/** The rows of the live screen as text, from one read (the library's own reading of lines makes one for each). */
export function screenLines(term: Terminal): string[] {
	const screen = (term as unknown as { wasmTerm?: WasmScreen }).wasmTerm;
	if (typeof screen?.getViewport !== "function") return [];
	screen.update();
	const cells = screen.getViewport() as { codepoint: number; width: number }[];
	const lines: string[] = [];
	for (let y = 0; y < screen.rows; y++) {
		let line = "";
		for (let x = 0; x < screen.cols; x++) {
			const cell = cells[y * screen.cols + x];
			if (cell && cell.width !== 0) line += cell.codepoint ? String.fromCodePoint(cell.codepoint) : " ";
		}
		lines.push(line.trimEnd());
	}
	return lines;
}
