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
	dispose(): void;
	/** ghostty-web's own copy-on-select goes through fixWideSpacing (private API; for tests). */
	copyHooked: boolean;
}

// Characters that occupy two terminal cells: CJK, kana, Hangul, full-width
// forms, and emoji.
const WIDE_THEN_SPACE =
	/([\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6\u{1F300}-\u{1FAFF}\u{20000}-\u{3FFFD}]) /gu;
const WIDE_CHARACTER =
	/[\u1100-\u115F\u2329\u232A\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\u3000-\u303E\uFE10-\uFE19\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6\u{1F300}-\u{1FAFF}\u{20000}-\u{3FFFD}]/u;
const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * ghostty-web returns the second cell of a wide character as a space, so
 * "日本語" is copied as "日 本 語". Dropping the one space after each wide
 * character restores the text (a real space after it shows up as two).
 */
export const fixWideSpacing = (text: string) => text.replace(WIDE_THEN_SPACE, "$1");

export function attachTerminalInput(term: Terminal, host: HTMLElement, colors: { background: string; text: string }): TerminalInput {
	const input = term.textarea;
	if (!input) return { focus: () => term.focus(), dispose: () => {}, copyHooked: false };

	// Nothing may be typed into the host itself.
	host.removeAttribute("contenteditable");
	let composing = false;
	const composition = document.createElement("span");
	composition.className = "terminal-ime-composition";
	composition.setAttribute("aria-hidden", "true");
	Object.assign(composition.style, {
		position: "absolute",
		display: "none",
		pointerEvents: "none",
		overflow: "hidden",
		whiteSpace: "pre",
	});
	host.append(composition);

	const cell = () => ({
		width: term.renderer?.charWidth ?? 8,
		height: term.renderer?.charHeight ?? 16,
	});

	const cellCount = (text: string) => {
		let cells = 0;
		for (const { segment } of GRAPHEMES.segment(text)) cells += WIDE_CHARACTER.test(segment) ? 2 : 1;
		return cells;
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
		composition.style.width = input.style.width;
	};

	const renderComposition = () => {
		composition.replaceChildren();
		for (const { segment } of GRAPHEMES.segment(input.value)) {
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
	};

	const reveal = (visible: boolean) => {
		composing = visible;
		Object.assign(input.style, {
			opacity: visible ? "1" : "0",
			clipPath: visible ? "none" : "inset(50%)",
			width: visible ? `${cell().width}px` : "1px",
			zIndex: visible ? "3" : "",
			font: `${term.options.fontSize}px ${term.options.fontFamily}`,
			color: visible ? "transparent" : colors.text,
			background: colors.background,
			textDecoration: "none",
			outline: "none",
		});
		Object.assign(composition.style, {
			display: visible ? "flex" : "none",
			zIndex: visible ? "4" : "",
			font: input.style.font,
			color: colors.text,
		});
		if (!visible) composition.replaceChildren();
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
	const onFocusChange = () => term.renderer?.setCursorBlink(document.activeElement === input && term.options.cursorBlink);

	input.addEventListener("compositionstart", onStart);
	input.addEventListener("compositionupdate", onUpdate);
	input.addEventListener("compositionend", onEnd);
	input.addEventListener("input", onInput);
	input.addEventListener("focus", onFocusChange);
	input.addEventListener("blur", onFocusChange);
	host.addEventListener("focus", onHostFocus);
	host.addEventListener("scroll", onScroll);
	host.addEventListener("copy", onCopy);
	host.addEventListener("cut", onCopy);
	const cursorMoved = term.onCursorMove(() => {
		if (!composing) follow();
	});
	follow();
	onFocusChange();

	return {
		focus: () => input.focus({ preventScroll: true }),
		copyHooked: Boolean(selection && copyToClipboard),
		dispose() {
			cursorMoved.dispose();
			input.removeEventListener("compositionstart", onStart);
			input.removeEventListener("compositionupdate", onUpdate);
			input.removeEventListener("compositionend", onEnd);
			input.removeEventListener("input", onInput);
			input.removeEventListener("focus", onFocusChange);
			input.removeEventListener("blur", onFocusChange);
			host.removeEventListener("focus", onHostFocus);
			host.removeEventListener("scroll", onScroll);
			host.removeEventListener("copy", onCopy);
			host.removeEventListener("cut", onCopy);
			composition.remove();
		},
	};
}
