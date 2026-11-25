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
}

export function attachTerminalInput(term: Terminal, host: HTMLElement, colors: { background: string; text: string }): TerminalInput {
	const input = term.textarea;
	if (!input) return { focus: () => term.focus(), dispose: () => {} };

	// Nothing may be typed into the host itself.
	host.removeAttribute("contenteditable");
	let composing = false;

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
	// Belt and braces: the host must never scroll, whatever ends up inside it.
	const onScroll = () => {
		host.scrollLeft = 0;
		host.scrollTop = 0;
	};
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
	const cursorMoved = term.onCursorMove(() => {
		if (!composing) follow();
	});
	follow();
	onFocusChange();

	return {
		focus: () => input.focus({ preventScroll: true }),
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
		},
	};
}
