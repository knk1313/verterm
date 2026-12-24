// Makes file paths printed in a terminal clickable (Cmd/Ctrl + click), e.g.
// "src/bun/server.ts:42:7" from a compiler error or an agent's summary.
// URLs are handled by ghostty-web's own provider (see index.ts for where they open).

import type { Terminal } from "ghostty-web";
import { rowText } from "./terminal-search";

export interface PathLinkHost {
	/** Root-relative path if `text` names an existing workspace file, else null. */
	resolve(text: string): Promise<string | null>;
	open(path: string, line?: number, column?: number): void;
}

// A run of path characters, optionally followed by :line or :line:column.
// Backslashes and a drive letter are included for Windows output.
const CANDIDATE = /(?:[A-Za-z]:)?[\w@.+~/\\-]+(?::\d+(?::\d+)?)?/g;
// The same with letters of any script (docs/設計メモ.md).
const ANY_SCRIPT = /(?:[A-Za-z]:)?[\p{L}\p{M}\p{N}_@.+~/\\-]+(?::\d+(?::\d+)?)?/gu;

/** Split "a/b.ts:12:3" into the path and its position. */
export function parsePathToken(token: string): { path: string; line?: number; column?: number } {
	// The lazy path part may itself contain a drive colon ("D:\\x.ts:3").
	const match = /^((?:[A-Za-z]:)?.*?)(?::(\d+)(?::(\d+))?)?$/.exec(token)!;
	return {
		path: match[1]!,
		line: match[2] ? Number(match[2]) : undefined,
		column: match[3] ? Number(match[3]) : undefined,
	};
}

/** Cheap filter before asking the server: looks like a file, not a word or a URL. */
function plausible(path: string, line: string, index: number): boolean {
	if (path.length < 3 || path.includes("//")) return false;
	if (/:\S*$/.test(line.slice(Math.max(0, index - 3), index))) return false; // tail of a URL ("host:80/x"), not "error: src/a.ts"
	return /[/\\]/.test(path) || /\.[A-Za-z][A-Za-z0-9]{0,9}$/.test(path);
}

/**
 * What may be a path in a row's text, and where it starts. Names with letters
 * outside ASCII come first, and each once more cut after its extension:
 * Japanese puts no space between a path and the word after it
 * ("docs/設計メモ.mdを更新"). The ASCII runs follow, as they may stand inside such
 * a run ("変更したsrc/app.tsを見る"). The caller asks which of them exist.
 */
export function pathCandidates(line: string): { text: string; start: number }[] {
	const found: { text: string; start: number }[] = [];
	const add = (raw: string, start: number) => {
		// Trailing punctuation belongs to the sentence, not the path.
		const text = raw.replace(/[.:]+$/, "");
		if (plausible(parsePathToken(text).path, line, start)) found.push({ text, start });
	};
	for (const match of line.matchAll(ANY_SCRIPT)) {
		if (!/[^\x00-\x7f]/.test(match[0])) continue; // CANDIDATE finds it
		add(match[0], match.index);
		const cut = /^.*\.[A-Za-z][A-Za-z0-9]{0,9}(?=[^\x00-\x7f])/.exec(match[0])?.[0];
		if (cut && /[^\x00-\x7f]/.test(cut)) add(cut, match.index);
	}
	for (const match of line.matchAll(CANDIDATE)) add(match[0], match.index);
	return found;
}

export function registerPathLinks(term: Terminal, host: PathLinkHost) {
	term.registerLinkProvider({
		provideLinks(y, callback) {
			const row = term.buffer.active.getLine(y);
			// Not translateToString(): it leaves out the empty cells (the second half of a wide
			// character, a tab, a gap the cursor jumped over), so what follows them on the row
			// was looked for, and underlined, that many cells too far left.
			const { text: line, cells, widths } = row ? rowText(row, (text) => text) : { text: "", cells: [], widths: [] };
			const pending = pathCandidates(line).map(({ text, start }) =>
				host.resolve(parsePathToken(text).path).then(
					(target) => (target ? { text, start, target } : null),
					() => null,
				),
			);
			if (pending.length === 0) {
				callback(undefined);
				return;
			}
			Promise.all(pending).then((found) => {
				const taken: { start: number; end: number }[] = [];
				const links = found.flatMap((link) => {
					if (!link) return [];
					const end = link.start + link.text.length;
					// Part of a longer name already found ("docs/" of "docs/設計メモ.md").
					if (taken.some((each) => link.start < each.end && end > each.start)) return [];
					taken.push({ start: link.start, end });
					const { line: lineNumber, column } = parsePathToken(link.text);
					return [
						{
							text: link.text,
							range: { start: { x: cells[link.start]!, y }, end: { x: cells[end - 1]! + widths[end - 1]! - 1, y } },
							activate: (event: MouseEvent) => {
								if (event.metaKey || event.ctrlKey) host.open(link.target, lineNumber, column);
							},
						},
					];
				});
				callback(links.length > 0 ? links : undefined);
			});
		},
	});
}
