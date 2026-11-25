// Makes file paths printed in a terminal clickable (Cmd/Ctrl + click), e.g.
// "src/bun/server.ts:42:7" from a compiler error or an agent's summary.
// URLs are handled by ghostty-web's own provider (see index.ts for where they open).

import type { Terminal } from "ghostty-web";

export interface PathLinkHost {
	/** Root-relative path if `text` names an existing workspace file, else null. */
	resolve(text: string): Promise<string | null>;
	open(path: string, line?: number, column?: number): void;
}

// A run of path characters, optionally followed by :line or :line:column.
// Backslashes and a drive letter are included for Windows output.
const CANDIDATE = /(?:[A-Za-z]:)?[\w@.+~/\\-]+(?::\d+(?::\d+)?)?/g;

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
	if (line.slice(Math.max(0, index - 3), index).includes(":")) return false; // tail of a URL
	return /[/\\]/.test(path) || /\.[A-Za-z][A-Za-z0-9]{0,9}$/.test(path);
}

export function registerPathLinks(term: Terminal, host: PathLinkHost) {
	term.registerLinkProvider({
		provideLinks(y, callback) {
			const line = term.buffer.active.getLine(y)?.translateToString(true) ?? "";
			const pending: Promise<{ text: string; start: number; target: string } | null>[] = [];
			for (const match of line.matchAll(CANDIDATE)) {
				// Trailing punctuation belongs to the sentence, not the path.
				const text = match[0].replace(/[.:]+$/, "");
				const { path } = parsePathToken(text);
				if (!plausible(path, line, match.index)) continue;
				pending.push(
					host.resolve(path).then(
						(target) => (target ? { text, start: match.index, target } : null),
						() => null,
					),
				);
			}
			if (pending.length === 0) {
				callback(undefined);
				return;
			}
			Promise.all(pending).then((found) => {
				const links = found.flatMap((link) => {
					if (!link) return [];
					const { line: lineNumber, column } = parsePathToken(link.text);
					return [
						{
							text: link.text,
							range: { start: { x: link.start, y }, end: { x: link.start + link.text.length - 1, y } },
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
