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

// Characters that occupy two terminal cells: CJK, kana, Hangul, full-width
// forms, and emoji.
const WIDE_THEN_SPACE =
	/([\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6\u{1F300}-\u{1FAFF}\u{20000}-\u{3FFFD}]) /gu;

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
	let paneFocused = false;
	let inputFocused = document.activeElement === input;
	let cursorBlink = term.options.cursorBlink;

	const cell = () => ({
		width: term.renderer?.charWidth ?? 8,
		height: term.renderer?.charHeight ?? 16,
	});

	/** Move the (normally invisible) input onto the cursor cell. */
	const follow = () => {
		const { width, height } = cell();
		const cursor = term.buffer.active;
		input.style.left = `${cursor.cursorX * width}px`;
		input.style.top = `${cursor.cursorY * height}px`;
		input.style.height = `${height}px`;
		input.style.lineHeight = `${height}px`;
	};

	/** Fit the visible composition box to its text (full-width characters take two cells). */
	const resize = () => {
		let cells = 1;
		for (const ch of input.value) cells += ch.charCodeAt(0) > 0xff ? 2 : 1;
		const available = host.clientWidth - Number.parseFloat(input.style.left || "0");
		input.style.width = `${Math.max(cell().width, Math.min(cells * cell().width, available))}px`;
	};

	const reveal = (visible: boolean) => {
		composing = visible;
		Object.assign(input.style, {
			opacity: visible ? "1" : "0",
			clipPath: visible ? "none" : "inset(50%)",
			width: visible ? `${cell().width}px` : "1px",
			zIndex: visible ? "3" : "",
			font: `${term.options.fontSize}px ${term.options.fontFamily}`,
			color: colors.text,
			background: colors.background,
			textDecoration: visible ? "underline" : "",
			outline: "none",
		});
	};

	const onStart = () => {
		follow();
		reveal(true);
	};
	const onUpdate = () => queueMicrotask(resize);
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
		if (composing) resize();
		else input.value = ""; // ordinary keys are sent by ghostty-web's keydown handler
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
		},
	};
}
