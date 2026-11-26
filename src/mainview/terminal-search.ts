// Find in a terminal: the visible screen and, on the normal screen, the
// scrollback. Full-screen apps on the alternate screen (vim, less) keep their
// own history; only what they show is searched.
//
// Rows are numbered as ghostty-web's buffer numbers them: 0 is the oldest line
// of the scrollback and the live screen is the last `rows` lines. Those
// numbers stay put while output is appended; they shift only when the
// scrollback is full and drops its oldest lines, or is cleared. The find bar
// collects again before moving after any output (stale()).
//
// The current match is shown as the terminal's selection (so ⌘C copies it).
// ghostty-web 0.4.0's public select(column, row, length) counts rows from the
// wrong end once the view is scrolled, so the selection's private fields are
// set instead; the package is pinned to an exact version for this and the
// other patches (terminal-render.ts). Without those fields the match is still
// scrolled into view, just not marked.

import type { Terminal } from "ghostty-web";
import { createFindUi, MAX_MATCHES, type FindBar, type FindUiOptions } from "./findbar";
import { fixWideSpacing } from "./terminal-input";

/** A match: buffer row, and its first and last cell (inclusive; a wide character's second cell included). */
export interface TerminalMatch {
	row: number;
	start: number;
	end: number;
}

interface Cell {
	getChars(): string;
	getWidth(): number;
}
interface Line {
	readonly length: number;
	getCell(x: number): Cell | undefined;
}

interface SelectionInternals {
	selectionManager?: {
		selectionStart: { col: number; absoluteRow: number } | null;
		selectionEnd: { col: number; absoluteRow: number } | null;
		isSelecting?: boolean;
	};
}

/**
 * The text of a row, lower-cased, with the cell each UTF-16 unit came from.
 * A wide character takes two cells; its second one reads as an empty cell
 * (ghostty-web's copy turns it into a space, see fixWideSpacing), so it is
 * skipped here and "日本語" stays searchable as written.
 */
export function rowText(line: Line): { text: string; cells: number[]; widths: number[] } {
	let text = "";
	const cells: number[] = [];
	const widths: number[] = [];
	for (let x = 0; x < line.length; x++) {
		const cell = line.getCell(x);
		if (!cell) continue;
		const width = cell.getWidth();
		if (width === 0) continue; // the trailing half of a wide character
		const piece = (cell.getChars() || " ").toLowerCase();
		text += piece;
		for (let unit = 0; unit < piece.length; unit++) {
			cells.push(x);
			widths.push(width);
		}
		if (width === 2) x++; // in case the trailing half reports width 1
	}
	return { text, cells, widths };
}

/** Every case-insensitive occurrence of `query` in the active screen (and the scrollback on the normal screen), top to bottom. */
export function findInTerminal(term: Terminal, query: string, limit = MAX_MATCHES): TerminalMatch[] {
	const needle = query.toLowerCase();
	const matches: TerminalMatch[] = [];
	if (!needle) return matches;
	const buffer = term.buffer.active;
	// The alternate screen's lines are only its rows; the selection numbers them after the scrollback.
	const offset = buffer.type === "alternate" ? term.getScrollbackLength() : 0;
	for (let y = 0; y < buffer.length; y++) {
		const line = buffer.getLine(y);
		if (!line) continue;
		const { text, cells, widths } = rowText(line);
		for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) {
			const last = at + needle.length - 1;
			matches.push({ row: offset + y, start: cells[at]!, end: cells[last]! + widths[last]! - 1 });
			if (matches.length >= limit) return matches;
		}
	}
	return matches;
}

/** Selects the match (see the note at the top); false if ghostty-web's internals are not there. */
export function selectMatch(term: Terminal, match: TerminalMatch | null): boolean {
	const selection = (term as unknown as SelectionInternals).selectionManager;
	if (!selection || !("selectionStart" in selection) || !("selectionEnd" in selection)) return false;
	selection.isSelecting = false;
	selection.selectionStart = match ? { col: match.start, absoluteRow: match.row } : null;
	selection.selectionEnd = match ? { col: match.end, absoluteRow: match.row } : null;
	return true;
}

/** Whether the terminal's selection is exactly this match. */
export function isSelected(term: Terminal, match: TerminalMatch): boolean {
	const selection = (term as unknown as SelectionInternals).selectionManager;
	const { selectionStart: start, selectionEnd: end } = selection ?? {};
	return !!start && !!end && start.absoluteRow === match.row && end.absoluteRow === match.row && start.col === match.start && end.col === match.end;
}

/** Scrolls the view so that buffer row `row` is on screen (centred if it was not). */
export function scrollToRow(term: Terminal, row: number) {
	const scrollback = term.getScrollbackLength();
	const onScreen = row - scrollback + term.getViewportY();
	if (onScreen >= 0 && onScreen <= term.rows - 1) return;
	// viewportY counts the lines scrolled back from the bottom.
	term.scrollToLine(Math.max(0, Math.min(scrollback, scrollback - row + Math.floor(term.rows / 2))));
}

export interface TerminalFind extends FindBar {
	/** The matches of the last search (for tests). */
	matches(): readonly TerminalMatch[];
	/** How many lines (scrollback and screen) the last search read (for tests). */
	scanned(): number;
	/**
	 * The current match (for tests): its row in the view (0 = top; outside
	 * 0..rows-1 = scrolled out), and the selected text if it is the selection.
	 */
	current(): { match: TerminalMatch; viewRow: number; rows: number; selected: string | null } | null;
}

/**
 * @param host     where the bar goes (top-right corner)
 * @param terminal the terminal, once it has started
 * @param changes  counts output written to the terminal (stale matches)
 * @param redraw   repaint the terminal (the selection changed)
 */
export function createTerminalFind(
	host: HTMLElement,
	terminal: () => Terminal | null,
	changes: () => number,
	redraw: () => void,
	options: FindUiOptions = {},
): TerminalFind {
	let found: TerminalMatch[] = [];
	let shown: TerminalMatch | null = null;
	let seen = -1;
	let scanned = 0;
	// ghostty-web clears the selection on any click outside the terminal (a
	// document listener), which would drop the match just selected by the
	// next / previous buttons. Clicks in the find bar stop at the host.
	const keepSelection = (event: MouseEvent) => {
		if ((event.target as Element | null)?.closest?.(".find-bar")) event.stopPropagation();
	};
	host.addEventListener("click", keepSelection);
	const bar = createFindUi(
		host,
		{
			collect(query) {
				const term = terminal();
				seen = changes();
				found = term ? findInTerminal(term, query) : [];
				scanned = term?.buffer.active.length ?? 0;
				return found.length;
			},
			reveal(index) {
				const term = terminal();
				const match = found[index];
				if (!term || !match) return;
				scrollToRow(term, match.row);
				shown = match;
				selectMatch(term, match);
				redraw();
			},
			clear() {
				const term = terminal();
				found = [];
				// Leave a selection the user made since alone.
				if (term && shown && isSelected(term, shown)) {
					selectMatch(term, null);
					redraw();
				}
				shown = null;
			},
			stale: () => changes() !== seen,
		},
		options,
	);
	return {
		...bar,
		matches: () => found,
		scanned: () => scanned,
		current() {
			const term = terminal();
			if (!term || !shown) return null;
			return {
				match: shown,
				viewRow: shown.row - term.getScrollbackLength() + term.getViewportY(),
				rows: term.rows,
				selected: isSelected(term, shown) ? fixWideSpacing(term.getSelection()) : null,
			};
		},
	};
}
