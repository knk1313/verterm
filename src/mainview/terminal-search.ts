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
// Reading every row is what a search costs (ghostty-web's public getLine()
// refreshes the render state and makes an object per cell, about 0.1 s per
// 10,000 lines of 200 columns). So the rows' text is kept while nothing has
// been written to the terminal: typing more of the query reads nothing again.
// And the text is read straight from ghostty-web's WASM terminal, one row at a
// time into one buffer (several times as fast). That uses the package's
// internals; the result is compared with the public API on some rows each
// time, and on a difference that terminal is read through the public API from
// then on. If the internals cannot be used (missing, or a read fails), only
// that read goes through the public API. Rows that contain the query are read
// again through the public API for the cells of each match. (#83)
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
 * Text as it is compared: lower-cased, with the final sigma made a plain one
 * (lower-casing a whole row turns a capital sigma at a word's end into "ς",
 * one character at a time into "σ"; both readers must agree).
 */
const folded = (text: string) => text.toLowerCase().replace(/ς/g, "σ");

/**
 * The text of a row, lower-cased (or as `fold` makes it), with the cell each UTF-16 unit came from.
 * A wide character takes two cells; its second one reads as an empty cell
 * (ghostty-web's copy turns it into a space, see fixWideSpacing), so it is
 * skipped here and "日本語" stays searchable as written.
 */
export function rowText(line: Line, fold: (text: string) => string = folded): { text: string; cells: number[]; widths: number[] } {
	let text = "";
	const cells: number[] = [];
	const widths: number[] = [];
	for (let x = 0; x < line.length; x++) {
		const cell = line.getCell(x);
		if (!cell) continue;
		const width = cell.getWidth();
		if (width === 0) continue; // the trailing half of a wide character
		const piece = fold(cell.getChars() || " ");
		text += piece;
		for (let unit = 0; unit < piece.length; unit++) {
			cells.push(x);
			widths.push(width);
		}
		if (width === 2) x++; // in case the trailing half reports width 1
	}
	return { text, cells, widths };
}

/** ghostty-web 0.4.0's WASM terminal (Terminal.wasmTerm): only what the fast reader uses. */
interface WasmTerm {
	handle: number;
	memory: WebAssembly.Memory;
	exports: {
		ghostty_wasm_alloc_u8_array(size: number): number;
		ghostty_wasm_free_u8_array(pointer: number, size: number): void;
		ghostty_terminal_get_scrollback_line(handle: number, row: number, pointer: number, cols: number): number;
		ghostty_render_state_get_viewport(handle: number, pointer: number, cells: number): number;
	};
	update(): unknown;
	getScrollbackLength(): number;
}

/** Bytes per cell in what the WASM terminal hands back: codepoint (u32) at 0, width (u8) at 11. */
const CELL_SIZE = 16;

/** WASM terminals whose fast reading gave a different text from the public API: not read that way again. */
const fastReaderBroken = new WeakSet<object>();

function wasmOf(term: Terminal): WasmTerm | null {
	const wasm = (term as unknown as { wasmTerm?: Partial<WasmTerm> }).wasmTerm;
	const exports = wasm?.exports;
	if (
		!wasm ||
		typeof wasm.handle !== "number" ||
		!(wasm.memory instanceof WebAssembly.Memory) ||
		typeof wasm.update !== "function" ||
		typeof wasm.getScrollbackLength !== "function" ||
		typeof exports?.ghostty_wasm_alloc_u8_array !== "function" ||
		typeof exports.ghostty_wasm_free_u8_array !== "function" ||
		typeof exports.ghostty_terminal_get_scrollback_line !== "function" ||
		typeof exports.ghostty_render_state_get_viewport !== "function"
	)
		return null;
	return wasm as WasmTerm;
}

/** The text of `cells` cells at `pointer` in WASM memory, read as rowText() reads a row of `cols` cells. */
function cellsText(memory: WebAssembly.Memory, pointer: number, cells: number, cols: number, codes: number[]): string {
	const bytes = new Uint8Array(memory.buffer, pointer, cells * CELL_SIZE);
	const words = new Uint32Array(memory.buffer, pointer, (cells * CELL_SIZE) / 4);
	codes.length = 0;
	for (let x = 0; x < cols; x++) {
		// Past what was handed back: an empty cell, as ghostty-web's getCell() makes it.
		if (x >= cells) {
			codes.push(32);
			continue;
		}
		const width = bytes[x * CELL_SIZE + 11]!;
		if (width === 0) continue;
		const code = words[(x * CELL_SIZE) / 4]!;
		codes.push(code === 0 ? 32 : code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? 0xfffd : code);
		if (width === 2) x++;
	}
	return String.fromCodePoint.apply(null, codes);
}

/**
 * Every row's text (folded, trailing spaces dropped) through the WASM terminal,
 * or null if its internals are not as expected. Rows are numbered as
 * buffer.getLine() numbers them.
 */
function readRowsFast(term: Terminal): string[] | null {
	const wasm = wasmOf(term);
	if (!wasm) return null;
	const buffer = term.buffer.active;
	const { cols, rows } = term;
	const scrollback = buffer.type === "normal" ? wasm.getScrollbackLength() : 0;
	if (buffer.length !== scrollback + rows) return null;
	const size = Math.max(cols, cols * rows) * CELL_SIZE;
	const pointer = wasm.exports.ghostty_wasm_alloc_u8_array(size);
	if (!pointer || pointer % 4 !== 0) {
		if (pointer) wasm.exports.ghostty_wasm_free_u8_array(pointer, size);
		return null;
	}
	const texts: string[] = new Array(buffer.length);
	const codes: number[] = [];
	try {
		wasm.update();
		for (let y = 0; y < scrollback; y++) {
			const cells = wasm.exports.ghostty_terminal_get_scrollback_line(wasm.handle, y, pointer, cols);
			if (cells < 0 || cells > cols) return null;
			texts[y] = folded(cellsText(wasm.memory, pointer, cells, cols, codes)).trimEnd();
		}
		if (wasm.exports.ghostty_render_state_get_viewport(wasm.handle, pointer, cols * rows) < 0) return null;
		for (let y = 0; y < rows; y++) {
			texts[scrollback + y] = folded(cellsText(wasm.memory, pointer + y * cols * CELL_SIZE, cols, cols, codes)).trimEnd();
		}
	} finally {
		wasm.exports.ghostty_wasm_free_u8_array(pointer, size);
	}
	return texts;
}

/** One row's text through the public API, as readRowsFast() keeps it. */
function publicText(term: Terminal, y: number): string {
	const line = term.buffer.active.getLine(y);
	return line ? rowText(line).text.trimEnd() : "";
}

/** Rows compared with the public API after a fast read: both ends of the scrollback and the screen, and 32 spread over all. */
function sampleRows(length: number, rows: number): number[] {
	const scrollback = length - rows;
	const samples = [0, scrollback - 1, scrollback, length - 1];
	for (let n = 0; n < 32; n++) samples.push(Math.floor(((n + 0.5) * length) / 32));
	return samples.filter((y) => y >= 0 && y < length);
}

/**
 * Every row's text (folded, trailing spaces dropped), and how it was read:
 * through the WASM terminal when that gives the same text as the public API on
 * the rows sampleRows() picks. On a difference, through the public API, and for
 * this terminal from then on; if the internals cannot be used, through the
 * public API this time only.
 *
 * The two agree by construction for ghostty-web 0.4.0: its getChars() is the
 * cell's codepoint alone (a cluster's other codepoints are not added), as
 * here. The comparison is there for a version that reads cells differently.
 */
export function readRows(term: Terminal): { texts: string[]; fast: boolean } {
	const buffer = term.buffer.active;
	const wasm = (term as unknown as { wasmTerm?: object }).wasmTerm;
	if (wasm && !fastReaderBroken.has(wasm)) {
		let texts: string[] | null = null;
		try {
			texts = readRowsFast(term);
		} catch {
			// A WASM trap or a read out of its memory: as unusable, this time only.
		}
		if (texts && sampleRows(texts.length, term.rows).every((y) => texts[y] === publicText(term, y))) return { texts, fast: true };
		if (texts) {
			fastReaderBroken.add(wasm);
			console.warn("[terminal-search] reading rows from ghostty-web's WASM terminal gave a different text: using its public API");
		}
	}
	const texts: string[] = new Array(buffer.length);
	for (let y = 0; y < buffer.length; y++) texts[y] = publicText(term, y);
	return { texts, fast: false };
}

/**
 * Every case-insensitive occurrence of `query` in the active buffer, top to
 * bottom. On the normal screen that includes the scrollback; on the alternate
 * screen ghostty-web reports no scrollback (its length is 0), so the rows are
 * the screen's own and need no offset for the selection.
 *
 * `texts` (from readRows) picks the rows to look at; only those are read
 * again, for the cells. Without it every row is read.
 */
export function findInTerminal(term: Terminal, query: string, limit = MAX_MATCHES, texts?: readonly string[]): TerminalMatch[] {
	const needle = folded(query);
	const matches: TerminalMatch[] = [];
	if (!needle) return matches;
	// The kept texts have no trailing spaces: a query that ends in spaces may
	// still match there (the row is read in full below).
	const probe = needle.trimEnd();
	const buffer = term.buffer.active;
	for (let y = 0; y < buffer.length; y++) {
		if (texts && !texts[y]?.includes(probe)) continue;
		const line = buffer.getLine(y);
		if (!line) continue;
		const { text, cells, widths } = rowText(line);
		for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) {
			const last = at + needle.length - 1;
			matches.push({ row: y, start: cells[at]!, end: cells[last]! + widths[last]! - 1 });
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
	/** How many lines (scrollback and screen) the last search read; 0 when the kept text was used (for tests). */
	scanned(): number;
	/** How the rows were last read: "wasm" (ghostty-web's internals) or "public" (its API) (for tests). */
	reader(): "wasm" | "public" | null;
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
	let reader: "wasm" | "public" | null = null;
	// The rows' text, kept until output, a resize or a clear (changes()) or the bar
	// closes, and only for the terminal it was read from.
	let kept: { term: Terminal; changes: number; type: string; length: number; cols: number; texts: string[] } | null = null;
	const rowTexts = (term: Terminal) => {
		const buffer = term.buffer.active;
		const now = { term, changes: changes(), type: buffer.type, length: buffer.length, cols: term.cols };
		if (kept && kept.term === now.term && kept.changes === now.changes && kept.type === now.type && kept.length === now.length && kept.cols === now.cols) {
			scanned = 0;
			return kept.texts;
		}
		const { texts, fast } = readRows(term);
		kept = { ...now, texts };
		scanned = texts.length;
		reader = fast ? "wasm" : "public";
		return texts;
	};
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
				scanned = 0;
				found = term && query ? findInTerminal(term, query, MAX_MATCHES, rowTexts(term)) : [];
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
		{
			...options,
			onClose(quietly) {
				kept = null;
				options.onClose?.(quietly);
			},
		},
	);
	return {
		...bar,
		matches: () => found,
		scanned: () => scanned,
		reader: () => reader,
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
