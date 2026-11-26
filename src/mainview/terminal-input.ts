// Keyboard focus and IME handling for a ghostty-web terminal.
//
// ghostty-web makes its host element contenteditable and focuses that. An IME
// then composes straight into the host: the pending text lands at the host's
// top-left corner as a loose text node, pushes the canvas down and lets the
// host scroll sideways. Instead we keep focus on ghostty-web's hidden
// <textarea>, park it on the terminal cursor, and reveal it while composing,
// so both the pending text and the candidate window appear at the cursor.

import type { Terminal } from "ghostty-web";

export interface TerminalInput {
	focus(): void;
	setFocused(focused: boolean): void;
	setCursorBlink(enabled: boolean): void;
	dispose(): void;
	/** ghostty-web's own copy-on-select goes through fixWideSpacing (private API; for tests). */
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
const segmenter = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
	? new Intl.Segmenter(undefined, { granularity: "grapheme" })
	: null;

const graphemes = (text: string): string[] => {
	if (segmenter) return Array.from(segmenter.segment(text), ({ segment }) => segment);
	const result: string[] = [];
	let regionalIndicators = 0;
	let joined = false;
	for (const character of Array.from(text)) {
		const codePoint = character.codePointAt(0)!;
		const isMark =
			(codePoint >= 0x0300 && codePoint <= 0x036f) ||
			(codePoint >= 0x1ab0 && codePoint <= 0x1aff) ||
			(codePoint >= 0x1dc0 && codePoint <= 0x1dff) ||
			(codePoint >= 0x20d0 && codePoint <= 0x20ff) ||
			(codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
			(codePoint >= 0xfe20 && codePoint <= 0xfe2f) ||
			(codePoint >= 0xe0100 && codePoint <= 0xe01ef) ||
			(codePoint >= 0x1f3fb && codePoint <= 0x1f3ff);
		const isRegionalIndicator = codePoint >= 0x1f1e6 && codePoint <= 0x1f1ff;
		if (!result.length || (!isMark && character !== "\u200d" && !joined && !(isRegionalIndicator && regionalIndicators % 2))) {
			result.push(character);
		} else {
			result[result.length - 1] += character;
		}
		joined = character === "\u200d";
		regionalIndicators = isRegionalIndicator ? regionalIndicators + 1 : isMark || joined ? regionalIndicators : 0;
	}
	return result;
};

/**
 * ghostty-web returns the second cell of a wide character as a space, so
 * "日本語" is copied as "日 本 語". Dropping the one space after each wide
 * character restores the text (a real space after it shows up as two).
 */
export const fixWideSpacing = (text: string) => text.replace(WIDE_THEN_SPACE, "$1");

export function attachTerminalInput(
	term: Terminal,
	host: HTMLElement,
	colors: { background: string; text: string },
	isMac: boolean,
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
	let composing = false;
	const composition = document.createElement("span");
	composition.className = "terminal-ime-composition";
	composition.setAttribute("aria-hidden", "true");
	const caret = document.createElement("span");
	caret.className = "terminal-ime-caret";
	caret.setAttribute("aria-hidden", "true");
	Object.assign(caret.style, {
		position: "absolute",
		top: "20%",
		height: "60%",
		borderLeft: "1px solid currentColor",
		pointerEvents: "none",
	});
	Object.assign(composition.style, {
		position: "absolute",
		display: "none",
		pointerEvents: "none",
		overflowX: "auto",
		overflowY: "hidden",
		scrollbarWidth: "none",
		whiteSpace: "pre",
	});
	composition.append(caret);
	host.append(composition);
	input.wrap = "off";
	let paneFocused = false;
	let inputFocused = document.activeElement === input;
	let cursorBlink = term.options.cursorBlink;

	const cell = () => ({
		width: term.renderer?.charWidth ?? 8,
		height: term.renderer?.charHeight ?? 16,
	});

	const cellCount = (text: string) => {
		let cells = 0;
		for (const segment of graphemes(text)) cells += WIDE_CHARACTER.test(segment) ? 2 : 1;
		return cells;
	};

	const syncScroll = () => {
		const caretCells = cellCount(input.value.slice(0, input.selectionStart));
		const caretOffset = caretCells * cell().width;
		const maxScroll = Math.max(0, composition.scrollWidth - composition.clientWidth);
		composition.scrollLeft = Math.min(maxScroll, Math.max(0, caretOffset - composition.clientWidth + cell().width));
	};

	/** Move the (normally invisible) input onto the cursor cell. */
	const follow = () => {
		const { width, height } = cell();
		const cursor = term.buffer.active;
		input.style.left = `${cursor.cursorX * width}px`;
		input.style.top = `${cursor.cursorY * height}px`;
		input.style.height = `${height}px`;
		input.style.lineHeight = `${height}px`;
		composition.style.left = input.style.left;
		composition.style.top = input.style.top;
		composition.style.height = `${height}px`;
		composition.style.lineHeight = `${height}px`;
	};

	/** Fit the visible composition box to its text (full-width characters take two cells). */
	const resize = () => {
		const cells = Math.max(1, cellCount(input.value));
		const available = host.clientWidth - Number.parseFloat(input.style.left || "0");
		input.style.width = `${Math.max(cell().width, Math.min(cells * cell().width, available))}px`;
		composition.style.left = input.style.left;
		composition.style.width = input.style.width;
		syncScroll();
	};

	const renderComposition = () => {
		composition.replaceChildren(caret);
		for (const segment of graphemes(input.value)) {
			const span = document.createElement("span");
			const width = cell().width * (WIDE_CHARACTER.test(segment) ? 2 : 1);
			span.textContent = segment;
			Object.assign(span.style, {
				display: "inline-block",
				flex: `0 0 ${width}px`,
				width: `${width}px`,
				height: "100%",
				lineHeight: "inherit",
				textDecoration: "underline",
			});
			composition.append(span);
		}
		const caretCells = cellCount(input.value.slice(0, input.selectionStart));
		caret.style.left = `${caretCells * cell().width}px`;
		queueMicrotask(syncScroll);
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
			color: visible ? "transparent" : colors.text,
			background: colors.background,
			textDecoration: "none",
			outline: "none",
		});
		Object.assign(composition.style, {
			display: visible ? "flex" : "none",
			zIndex: visible ? "4" : "",
			font: input.style.font,
			lineHeight: `${cell().height}px`,
			color: colors.text,
		});
		if (!visible) composition.replaceChildren(caret);
	};

	const onStart = () => {
		follow();
		reveal(true);
	};
	const onUpdate = () =>
		queueMicrotask(() => {
			resize();
			renderComposition();
		});
	const onEnd = () => {
		// ghostty-web's own listener (on the host) sends the committed text;
		// clear our copy after it has run.
		setTimeout(() => {
			input.value = "";
			reveal(false);
			follow();
		}, 0);
	};
	const onInput = () => {
		if (composing) {
			resize();
			renderComposition();
		} else input.value = ""; // ordinary keys are sent by ghostty-web's keydown handler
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
		term.paste(text);
	};
	// On macOS, Ctrl+V is an application shortcut (e.g. Claude Code's image
	// paste), not the system's text-paste shortcut. Forward its control byte.
	const onKeyDown = (event: KeyboardEvent) => {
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
		event.clipboardData?.setData("text/plain", fixWideSpacing(term.getSelection()));
		event.preventDefault();
	};
	// ghostty-web also copies by itself when a selection is finished; give
	// that path the same correction. (Private API: skipped if it is not there.)
	const selection = (term as unknown as { selectionManager?: { copyToClipboard?: (text: string) => unknown } })
		.selectionManager;
	const copyToClipboard = selection?.copyToClipboard?.bind(selection);
	if (selection && copyToClipboard) selection.copyToClipboard = (text) => copyToClipboard(fixWideSpacing(text));
	// A blinking cursor in a terminal you are not typing into is just noise.
	const onFocusChange = () => term.renderer?.setCursorBlink(paneFocused && inputFocused && cursorBlink);
	const onFocus = () => {
		inputFocused = true;
		onFocusChange();
	};
	const onBlur = () => {
		inputFocused = false;
		onFocusChange();
	};

	input.addEventListener("compositionstart", onStart);
	input.addEventListener("compositionupdate", onUpdate);
	input.addEventListener("compositionend", onEnd);
	input.addEventListener("input", onInput);
	input.addEventListener("scroll", syncScroll);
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
			input.removeEventListener("scroll", syncScroll);
			input.removeEventListener("focus", onFocus);
			input.removeEventListener("blur", onBlur);
			host.removeEventListener("focus", onHostFocus);
			host.removeEventListener("paste", onPaste, true);
			host.removeEventListener("keydown", onKeyDown, true);
			host.removeEventListener("scroll", onScroll);
			host.removeEventListener("copy", onCopy);
			host.removeEventListener("cut", onCopy);
			composition.remove();
		},
	};
}
