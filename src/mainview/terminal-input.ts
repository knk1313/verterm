// Keyboard focus and IME handling for a ghostty-web terminal.
//
// ghostty-web makes its host element contenteditable and focuses that. An IME
// then composes straight into the host: the pending text lands at the host's
// top-left corner as a loose text node, pushes the canvas down and lets the
// host scroll sideways. Instead we keep focus on ghostty-web's hidden
// <textarea>, park it on the terminal cursor, and reveal it while composing,
// so both the pending text and the candidate window appear at the cursor.

import type { GhosttyTerminal, Terminal } from "ghostty-web";
import { glyphX, rendererMetrics } from "./terminal-glyphs";
import { copyText } from "./overlay";

/**
 * Pasted text with ESC (0x1b) and the C1 controls (U+0080-U+009F, of which
 * CSI and OSC can start sequences on their own) removed. A web page can put
 * "\x1b[201~" on the clipboard: inside a bracketed paste it would end the
 * paste early, and the line breaks after it would then run as typed commands.
 * Line breaks, tabs and the other C0 controls (which start no sequence) are kept.
 */
export const sanitizePaste = (text: string) => text.replace(/[\x1b\x80-\x9f]/g, "");


/**
 * A composition that ended without the user confirming or cancelling it (#89:
 * Japanese text being composed sometimes vanished while left alone). Only
 * kinds, counts and timings: never the text itself, which is terminal input.
 */
export interface CompositionEnding {
	/**
	 * "dropped": it ended with nothing committed; "committed": its text was
	 * committed without a key or click (picking a candidate with the mouse
	 * in the IME's own window may also look like this).
	 */
	kind: "dropped" | "committed";
	/** Characters that were pending (dropped) or committed. */
	length: number;
	/** How long it had been left alone (since it last changed), in ms. */
	idleMs: number;
	/** Since the last key or click in the window, in ms (null: none yet). */
	sinceInputMs: number | null;
	windowFocused: boolean;
	pageVisible: boolean;
	inputFocused: boolean;
	/** Built-in browser tabs open in the window (their native views sit over the page). */
	browserViews: number;
	/** What happened in the window over the last few minutes, oldest first: "window-blur 80s". */
	recent: string[];
}

/** A key or click up to this long before a composition ends means the user ended it... */
const USER_ENDED_MS = 1000;
/** ...or this long after it (WebKit can send that key after compositionend). */
const KEY_AFTER_END_MS = 300;
/** How far back `recent` looks. */
const RECENT_MS = 5 * 60_000;
/** At most this many of them (the server keeps as many). */
const RECENT_COUNT = 20;
const pageEvents: { at: number; what: string }[] = [];
let lastUserInput: number | null = null;
let trackingPage = false;
/** The longest wait for a conversion to end: one whose end was never told must not hold a pane open for good. */
const COMPOSITION_WAIT_MS = 30_000;
/** The field a conversion is open in, anywhere in the page. */
let composingIn: Element | null = null;
/**
 * Run `run` now, or once the conversion in progress has ended: work that moves panes in the page would
 * lose its text. Looked at again and again rather than waited for: a field taken out of the page never says it ended.
 */
export function afterComposition(run: () => void, until = performance.now() + COMPOSITION_WAIT_MS) {
	if (composingIn?.isConnected && document.activeElement === composingIn && performance.now() < until) setTimeout(() => afterComposition(run, until), 50);
	else run();
}
const notePage = (what: string) => {
	pageEvents.push({ at: performance.now(), what });
	if (pageEvents.length > 30) pageEvents.shift();
};
/** Window-wide events that can end a composition; installed once for all terminals. */
function trackPage() {
	if (trackingPage) return;
	trackingPage = true;
	window.addEventListener("compositionstart", (event) => (composingIn = event.target as Element), true);
	window.addEventListener("compositionend", () => (composingIn = null), true);
	window.addEventListener("blur", () => notePage("window-blur"));
	window.addEventListener("focus", () => notePage("window-focus"));
	document.addEventListener("visibilitychange", () => notePage(document.hidden ? "page-hidden" : "page-visible"));
	// Capture: a key or click anywhere in the page counts, even one a handler stops.
	// Clicks are not kept in pageEvents: they are frequent and would push out the rarer events above.
	window.addEventListener("keydown", () => (lastUserInput = performance.now()), true);
	window.addEventListener("pointerdown", () => (lastUserInput = performance.now()), true);
}
function recentPageEvents(now: number): string[] {
	return pageEvents.filter(({ at }) => now - at <= RECENT_MS).slice(-RECENT_COUNT).map(({ at, what }) => `${what} ${Math.round((now - at) / 1000)}s`);
}

export interface TerminalInput {
	focus(): void;
	setFocused(focused: boolean): void;
	setCursorBlink(enabled: boolean): void;
	dispose(): void;
	/** ghostty-web's own copy-on-select goes through selectedText (private API; for tests). */
	copyHooked: boolean;
}

// Wide terminal characters: Hangul, CJK, full-width forms, and emoji.
// Emoji count as wide only when they are shown as emoji by default
// (Emoji_Presentation, East Asian Width W): U+1F321 and its kind stay narrow.
// U+FE0F (emoji presentation) is left out on purpose: it would make the copy
// correction drop a real space typed after "❤️", and count "©️" as two cells.
const WIDE_CHARACTER =
	/[\u1100-\u115F\u231A-\u231B\u2329-\u232A\u23E9-\u23EC\u23F0\u23F3\u25FD-\u25FE\u2614-\u2615\u2648-\u2653\u267F\u2693\u26A1\u26AA-\u26AB\u26BD-\u26BE\u26C4-\u26C5\u26CE\u26D4\u26EA\u26F2-\u26F3\u26F5\u26FA\u26FD\u2705\u270A-\u270B\u2728\u274C\u274E\u2753-\u2755\u2757\u2795-\u2797\u27B0\u27BF\u2B1B-\u2B1C\u2B50\u2B55\u2E80-\u303E\u3041-\u33FF\u3400-\u4DBF\u4E00-\uA4C6\uA960-\uA97C\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE19\uFE30-\uFE6B\uFF01-\uFF60\uFFE0-\uFFE6\u{16FE0}-\u{16FE4}\u{16FF0}-\u{16FF1}\u{17000}-\u{18D08}\u{1B000}-\u{1B2FB}\u{1F200}-\u{1F2FF}\u{20000}-\u{3FFFD}]|\p{Emoji_Presentation}/u;
const WIDE_THEN_SPACE = new RegExp(`(${WIDE_CHARACTER.source}) `, "gu");
const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
const graphemes = (text: string): string[] => (segmenter ? Array.from(segmenter.segment(text), ({ segment }) => segment) : Array.from(text));
/**
 * ghostty-web returns the second cell of a wide character as a space, so
 * "日本語" is copied as "日 本 語". Dropping the one space after each wide
 * character restores the text (a real space after it shows up as two).
 */
export const fixWideSpacing = (text: string) => text.replace(WIDE_THEN_SPACE, "$1");

/** ghostty-web 0.4.0's private fields the selection is read through, each possibly missing in another version. */
interface SelectionInternals {
	selectionManager?: { selectionStart?: CellPlace | null; selectionEnd?: CellPlace | null };
	wasmTerm?: Partial<Pick<GhosttyTerminal, "getLine" | "getScrollbackLine" | "getScrollbackLength" | "isRowWrapped">>;
}
/** A cell of the buffer: row 0 is the oldest line of the scrollback. */
interface CellPlace {
	col: number;
	absoluteRow: number;
}

/**
 * The terminal's selection as text to copy. ghostty-web ends every row with a
 * line break, also where a long line only wrapped at the right edge, so a URL
 * or a command shown on two rows was copied broken in two. Rows that carry on
 * the row above are joined to it, with the spaces at the edge, which
 * ghostty-web trims off each row.
 * Only for what is on the live screen (the last `rows` lines): ghostty-web
 * does not say which rows of the scrollback wrapped, so those keep their breaks.
 * On Windows it is ConPTY that says whether a row wrapped; that is not tried yet.
 */
export function selectedText(term: Terminal): string {
	const rows = term.getSelection().split("\n").map(fixWideSpacing);
	const { selectionManager: selection, wasmTerm: screen } = term as unknown as SelectionInternals;
	const ends = [selection?.selectionStart, selection?.selectionEnd];
	if (!ends[0] || !ends[1] || !screen?.isRowWrapped || !screen.getLine || !screen.getScrollbackLine || !screen.getScrollbackLength) return rows.join("\n");
	const begin = ends[0].absoluteRow < ends[1].absoluteRow ? ends[0] : ends[1];
	const first = begin.absoluteRow;
	if (rows.length !== Math.max(ends[0].absoluteRow, ends[1].absoluteRow) - first + 1) return rows.join("\n"); // a row was left out: which is which is not known
	const scrollback = screen.getScrollbackLength();
	return rows.reduce((text, row, index) => {
		const y = first + index - scrollback;
		if (y < 0 || !screen.isRowWrapped!(y)) return `${text}\n${row}`;
		const above = (y > 0 ? screen.getLine!(y - 1) : screen.getScrollbackLine!(scrollback - 1)) ?? [];
		let edge = above.length;
		// A wide character that did not fit in the last cell left it empty.
		if (above[edge - 1]?.codepoint === 0) edge--;
		const left = index === 1 ? begin.col : 0; // the first row is selected from here on
		let spaces = 0;
		while (edge - 1 - spaces >= left && above[edge - 1 - spaces]?.codepoint === 32) spaces++;
		return text + " ".repeat(spaces) + row;
	});
}

/**
 * Lay a composition out on the cell grid from the cursor column, wrapping at
 * the right edge as the committed text will (a wide character that does not
 * fit in the last column starts the next row). Rows count from the cursor row;
 * `col` and `row` at the end are where the caret goes.
 */
export function layoutComposition(text: string, startCol: number, columns: number) {
	const cols = Math.max(1, columns);
	const placed: { segment: string; col: number; row: number; span: number }[] = [];
	let col = startCol;
	let row = 0;
	for (const segment of graphemes(text)) {
		const span = WIDE_CHARACTER.test(segment) ? 2 : 1;
		if (col + span > cols && col > 0) {
			row += 1;
			col = 0;
		}
		placed.push({ segment, col, row, span });
		col += span;
	}
	// A caret past the last column is shown at the start of the next row.
	if (col >= cols) {
		row += 1;
		col = 0;
	}
	return { placed, col, row };
}

export function attachTerminalInput(
	term: Terminal,
	host: HTMLElement,
	/** Read on every use, so a theme switch applies to the next composition. */
	colors: () => { background: string; text: string; accent: string },
	isMac: boolean,
	/** Called when a composition ends without the user ending it (see CompositionEnding). */
	onCompositionEnding?: (ending: CompositionEnding) => void,
): TerminalInput {
	const input = term.textarea;
	if (!input) {
		let paneFocused = false;
		let cursorBlink = term.options.cursorBlink;
		const syncCursorBlink = () => term.renderer?.setCursorBlink(paneFocused && cursorBlink);
		return {
			focus: () => term.focus(),
			setFocused(focused) {
				paneFocused = focused;
				syncCursorBlink();
			},
			setCursorBlink(enabled) {
				cursorBlink = enabled;
				syncCursorBlink();
			},
			dispose: () => {},
			copyHooked: false,
		};
	}

	// Nothing may be typed into the host itself.
	host.removeAttribute("contenteditable");
	trackPage();
	let composing = false;
	/** Characters pending in the composition, and when it last changed (for CompositionEnding). */
	let pendingLength = 0;
	let changedAt = 0;
	/** Counts compositions begun, so the tidy-up after one can tell that the next has already started. */
	let compositions = 0;
	/**
	 * What the input already held when the composition began: the text an earlier
	 * composition committed, when the next began before that was tidied away (typing
	 * on after a conversion commits it and starts the next at once). Not part of this one.
	 */
	let carried = "";
	/** The composition's own text, and the caret's place in it. */
	const pending = () => {
		const skip = input.value.startsWith(carried) ? carried.length : 0;
		const text = input.value.slice(skip);
		return { text, caret: Math.max(0, Math.min(text.length, (input.selectionStart ?? input.value.length) - skip)) };
	};
	// The composition is drawn on a canvas with the renderer's font, cell
	// grid and glyph placement, so it looks exactly like the committed text.
	const composition = document.createElement("div");
	composition.className = "terminal-ime-composition";
	composition.setAttribute("aria-hidden", "true");
	Object.assign(composition.style, {
		position: "absolute",
		display: "none",
		pointerEvents: "none",
		overflow: "hidden",
	});
	const canvas = document.createElement("canvas");
	canvas.style.display = "block";
	composition.append(canvas);
	host.append(composition);
	input.wrap = "off";
	let paneFocused = false;
	let inputFocused = document.activeElement === input;
	let cursorBlink = term.options.cursorBlink;

	const cell = () => rendererMetrics(term);

	/** Move the (normally invisible) input onto the cursor cell. */
	const follow = () => {
		const { width, height } = cell();
		const cursor = term.buffer.active;
		input.style.left = `${cursor.cursorX * width}px`;
		input.style.top = `${cursor.cursorY * height}px`;
		input.style.height = `${height}px`;
		input.style.lineHeight = `${height}px`;
	};

	const renderComposition = () => {
		const { width: cellWidth, height, baseline } = cell();
		const cursor = term.buffer.active;
		const startCol = Math.min(cursor.cursorX, Math.max(0, term.cols - 1));
		const { text: composed, caret: caretAt } = pending();
		const { placed } = layoutComposition(composed, startCol, term.cols);
		const caret = layoutComposition(composed.slice(0, caretAt), startCol, term.cols);
		// The rows the text covers, plus the next one only when the caret is there.
		const rows = Math.max(placed.at(-1)?.row ?? 0, caret.row) + 1;
		// Near the bottom, lift the box so every row stays on screen. A composition
		// taller than the terminal (a long sentence in a small pane) is lifted
		// only as far as it takes to keep the caret's row on screen (past the top).
		const top = rows <= term.rows ? Math.max(0, Math.min(cursor.cursorY, term.rows - rows)) : Math.min(cursor.cursorY, term.rows - 1 - caret.row);
		const boxWidth = Math.max(cellWidth, term.cols * cellWidth);
		const boxHeight = rows * height;
		const ratio = window.devicePixelRatio || 1;
		const pixelWidth = Math.ceil(boxWidth * ratio);
		const pixelHeight = Math.ceil(boxHeight * ratio);
		// Only reallocate the canvas backing store when its dimensions actually change.
		if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
			canvas.width = pixelWidth;
			canvas.height = pixelHeight;
			canvas.style.width = `${boxWidth}px`;
			canvas.style.height = `${boxHeight}px`;
		}
		const ctx = canvas.getContext("2d");
		if (ctx) {
			ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
			ctx.clearRect(0, 0, boxWidth, boxHeight);
			const { background, text, accent } = colors();
			// Paint only the cells the composition covers; the rest of the box
			// is transparent, so the text around it stays visible.
			const runs = new Map<number, { from: number; to: number }>();
			for (const { col, row, span } of placed) {
				const run = runs.get(row);
				runs.set(row, { from: Math.min(run?.from ?? col, col), to: Math.max(run?.to ?? col, col + span) });
			}
			// The caret cell is painted too: the input sits under it (see below), and
			// the opaque canvas hides WebKit's own caret and marked-text underline.
			const caretRun = runs.get(caret.row);
			runs.set(caret.row, { from: Math.min(caretRun?.from ?? caret.col, caret.col), to: Math.max(caretRun?.to ?? caret.col, caret.col + 1) });
			ctx.fillStyle = background;
			for (const [row, { from, to }] of runs) ctx.fillRect(from * cellWidth, row * height, (to - from) * cellWidth, height);
			ctx.font = `${term.options.fontSize}px ${term.options.fontFamily}`;
			ctx.textBaseline = "alphabetic";
			ctx.textAlign = "left";
			ctx.fillStyle = text;
			for (const { segment, col, row, span } of placed) {
				const x = col * cellWidth;
				ctx.fillText(segment, glyphX(ctx, segment, x, span === 1 ? 0 : span * cellWidth), row * height + baseline);
			}
			// One continuous underline per row in the theme accent, as for the terminal cursor.
			ctx.fillStyle = accent;
			const underlined = new Map<number, { from: number; to: number }>();
			for (const { col, row, span } of placed) {
				const run = underlined.get(row);
				underlined.set(row, { from: Math.min(run?.from ?? col, col), to: Math.max(run?.to ?? col, col + span) });
			}
			for (const [row, { from, to }] of underlined) ctx.fillRect(from * cellWidth, (row + 1) * height - 2, (to - from) * cellWidth, 2);
		}
		Object.assign(composition.style, {
			left: "0px",
			top: `${top * height}px`,
			width: `${boxWidth}px`,
			height: `${boxHeight}px`,
		});
		// The (transparent) input sits on the caret cell, so the IME's candidate
		// window opens where the user is typing, on whichever row that is.
		input.style.left = `${caret.col * cellWidth}px`;
		input.style.top = `${(top + caret.row) * height}px`;
		input.style.width = `${cellWidth}px`;
		// Scroll the input's own (invisible) text so its caret is in that one
		// cell, wherever the caret is: WebKit places the candidate window there.
		if (ctx) input.scrollLeft = ctx.measureText(input.value.slice(0, input.selectionStart ?? input.value.length)).width;
		else input.scrollLeft = input.scrollWidth;
	};

	const reveal = (visible: boolean) => {
		composing = visible;
		Object.assign(input.style, {
			opacity: visible ? "1" : "0",
			clipPath: visible ? "none" : "inset(50%)",
			width: visible ? `${cell().width}px` : "1px",
			zIndex: visible ? "3" : "",
			font: `${term.options.fontSize}px ${term.options.fontFamily}`,
			// The font shorthand resets line-height; keep the cell height.
			lineHeight: `${cell().height}px`,
			color: visible ? "transparent" : colors().text,
			background: colors().background,
			textDecoration: "none",
			caretColor: "transparent",
			outline: "none",
		});
		Object.assign(composition.style, {
			display: visible ? "block" : "none",
			zIndex: visible ? "4" : "",
		});
		if (!visible && (canvas.width !== 0 || canvas.height !== 0)) {
			canvas.width = 0;
			canvas.height = 0;
		}
	};

	const onStart = () => {
		compositions++;
		carried = input.value;
		pendingLength = 0;
		changedAt = performance.now();
		follow();
		reveal(true);
	};
	const onUpdate = (event: Event) => {
		pendingLength = ((event as CompositionEvent).data ?? input.value).length;
		changedAt = performance.now();
		queueMicrotask(renderComposition);
	};
	/** Report a composition that ended with no key or click around it (#89). */
	const checkEnding = (event: Event) => {
		const now = performance.now();
		const committed = ((event as CompositionEvent).data ?? "").length;
		const kind = committed > 0 ? "committed" : "dropped";
		// Nothing was pending (an empty composition).
		if (kind === "dropped" && pendingLength === 0) return;
		const ending = {
			kind,
			length: kind === "dropped" ? pendingLength : committed,
			idleMs: Math.round(now - changedAt),
			windowFocused: document.hasFocus(),
			pageVisible: !document.hidden,
			inputFocused: document.activeElement === input,
			browserViews: document.querySelectorAll("electrobun-webview").length,
			recent: recentPageEvents(now),
		} as const;
		// WebKit may send the Enter or Escape that ended it after compositionend,
		// so look again a little later.
		setTimeout(() => {
			// The user ended it (Enter, Escape, Backspace, a click).
			if (lastUserInput !== null && lastUserInput > now - USER_ENDED_MS) return;
			onCompositionEnding?.({ ...ending, sinceInputMs: lastUserInput === null ? null : Math.round(now - lastUserInput) });
		}, KEY_AFTER_END_MS);
	};
	const onEnd = (event: Event) => {
		checkEnding(event);
		pendingLength = 0;
		// ghostty-web's own listener (on the host) sends the committed text;
		// clear our copy after it has run. Not when the next composition has begun
		// meanwhile (typing on after a conversion: the IME commits and starts anew
		// at once, sometimes before this timer): emptying the input then took that
		// composition's text away under the IME, and hid it while it went on.
		const ended = compositions;
		setTimeout(() => {
			if (compositions !== ended) return;
			carried = "";
			input.value = "";
			reveal(false);
			follow();
		}, 0);
	};
	const onInput = (event: Event) => {
		if (composing) {
			renderComposition();
			return;
		}
		// ghostty-web types ordinary keys from keydown and cancels them, so no
		// text reaches the input for those. What does arrive here came without a
		// keydown ghostty-web could use: an IME inserting text without composing
		// it (a full-width space; keydown is the IME's keyCode 229), Option+¥ for
		// a backslash, the emoji viewer, dictation. Type it, or it is lost.
		const { inputType, data, isComposing } = event as InputEvent;
		// The IME's own text, though no composition is known here: leave it to the IME (emptying the input would end it).
		if (isComposing) return;
		if (data && (inputType === "insertText" || inputType === "insertReplacementText")) term.input(data, true);
		input.value = "";
	};
	// Clicking the padding or tabbing into the host must still end up in the input.
	const onHostFocus = () => input.focus({ preventScroll: true });
	// ghostty-web's DOM paste handler sends clipboard text directly to onData,
	// skipping Terminal.paste() and its bracketed-paste handling.
	const onPaste = (event: ClipboardEvent) => {
		const text = event.clipboardData?.getData("text/plain") || event.clipboardData?.getData("text");
		if (!text) {
			// Nothing to type, e.g. a screenshot on the clipboard. A program
			// that asked for bracketed paste (Claude Code) gets an empty one and
			// reads the image from the system clipboard itself, as it does in
			// other terminals. Anything else is left as it was.
			if (!term.getMode(2004)) return;
			event.preventDefault();
			event.stopPropagation();
			term.paste("");
			return;
		}
		event.preventDefault();
		event.stopPropagation();
		// Text of nothing but ESC and C1 controls leaves nothing to type. It is
		// dropped: an empty bracketed paste would read as an image paste (above).
		const clean = sanitizePaste(text);
		if (clean) term.paste(clean);
	};
	// On macOS, Ctrl+V is an application shortcut (e.g. Claude Code's image
	// paste), not the system's text-paste shortcut. Forward its control byte.
	const onKeyDown = (event: KeyboardEvent) => {
		// Cmd+letter on macOS is never typing: it is a verTerm shortcut (taken
		// before this, in the capture phase), a key of the application menu
		// (src/bun/menu.ts: Quit, Hide, Minimize, Undo, Cut, Copy, Paste, Select
		// All), or nothing. ghostty-web encoded it for the shell, which typed the
		// letter, and cancelled the event, and a cancelled key never reaches the
		// menu (Cmd+Q did nothing while the terminal had the keyboard). Keep it
		// from ghostty-web, uncancelled. (Cmd+C and Cmd+V ghostty-web already
		// leaves alone; they come here too, and nothing changes for them.)
		if (isMac && event.metaKey && !event.ctrlKey && /^Key[A-Z]$/.test(event.code)) {
			event.stopPropagation();
			return;
		}
		if (!isMac || !event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || event.code !== "KeyV") return;
		event.preventDefault();
		event.stopPropagation();
		term.input("\x16", true);
	};
	// Belt and braces: the host must never scroll, whatever ends up inside it.
	const onScroll = () => {
		host.scrollLeft = 0;
		host.scrollTop = 0;
	};
	// Cmd/Ctrl+C from the Edit menu arrives as a "copy" event on the (empty)
	// input; what the user means is the text selected on the canvas.
	const onCopy = (event: ClipboardEvent) => {
		if (!term.hasSelection()) return;
		event.clipboardData?.setData("text/plain", selectedText(term));
		event.preventDefault();
	};
	// ghostty-web also copies by itself when a selection is finished; give
	// that path the same correction, and the app's own clipboard writer:
	// ghostty-web's fallback (used when the Clipboard API refuses) moves the
	// IME input to a fixed spot off screen and fills it with the copied text,
	// and leaves it there. (Private API: skipped if it is not there.)
	const selection = (term as unknown as { selectionManager?: { copyToClipboard?: (text: string) => unknown } })
		.selectionManager;
	const copyToClipboard = selection?.copyToClipboard;
	// A plain click counts as a selection there too (one cell, start = end), and copied the
	// character under it: clicking into the terminal replaced what was on the clipboard, such
	// as a screenshot about to be pasted. Only a real selection (more than one cell) is copied.
	if (selection && copyToClipboard)
		selection.copyToClipboard = () => {
			if (term.hasSelection()) return copyText(selectedText(term));
		};
	// A blinking cursor in a terminal you are not typing into is just noise.
	const onFocusChange = () => term.renderer?.setCursorBlink(paneFocused && inputFocused && cursorBlink);
	const onFocus = () => {
		inputFocused = true;
		notePage("terminal-focus");
		onFocusChange();
	};
	const onBlur = () => {
		inputFocused = false;
		notePage("terminal-blur");
		onFocusChange();
	};

	input.addEventListener("compositionstart", onStart);
	input.addEventListener("compositionupdate", onUpdate);
	input.addEventListener("compositionend", onEnd);
	input.addEventListener("input", onInput);
	input.addEventListener("focus", onFocus);
	input.addEventListener("blur", onBlur);
	host.addEventListener("focus", onHostFocus);
	host.addEventListener("paste", onPaste, true);
	host.addEventListener("keydown", onKeyDown, true);
	host.addEventListener("scroll", onScroll);
	host.addEventListener("copy", onCopy);
	host.addEventListener("cut", onCopy);
	const cursorMoved = term.onCursorMove(() => {
		if (!composing) follow();
	});
	follow();
	onFocusChange();

	return {
		focus() {
			input.focus({ preventScroll: true });
			inputFocused = document.activeElement === input;
			onFocusChange();
		},
		setFocused(focused) {
			paneFocused = focused;
			onFocusChange();
		},
		setCursorBlink(enabled) {
			cursorBlink = enabled;
			onFocusChange();
		},
		copyHooked: Boolean(selection && copyToClipboard),
		dispose() {
			cursorMoved.dispose();
			input.removeEventListener("compositionstart", onStart);
			input.removeEventListener("compositionupdate", onUpdate);
			input.removeEventListener("compositionend", onEnd);
			input.removeEventListener("input", onInput);
			input.removeEventListener("focus", onFocus);
			input.removeEventListener("blur", onBlur);
			host.removeEventListener("focus", onHostFocus);
			host.removeEventListener("paste", onPaste, true);
			host.removeEventListener("keydown", onKeyDown, true);
			host.removeEventListener("scroll", onScroll);
			host.removeEventListener("copy", onCopy);
			host.removeEventListener("cut", onCopy);
			canvas.width = 0;
			canvas.height = 0;
			composition.remove();
		},
	};
}
