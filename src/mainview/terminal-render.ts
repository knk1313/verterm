// Draws a ghostty-web terminal only when something changed.
//
// ghostty-web 0.4.0 repaints from a requestAnimationFrame loop that never
// stops: every terminal, visible or not, 60 times a second (and with a
// blinking cursor it redraws the cursor row each time). With a few terminals
// open that is a constant load on the CPU and GPU of an idle app.
//
// This replaces that loop with a demand-driven one: full frame rate for a
// short while after any activity (output, typing, mouse, scrolling), a slow
// heartbeat for the cursor blink while visible, and nothing at all while the
// terminal is hidden (a background tab or workspace, or a hidden window).
// Output that arrives meanwhile only updates the terminal's state; the WASM
// side keeps the changed rows marked until they are drawn, and the whole
// screen is repainted when the terminal is shown again (redraw() from the
// tab's onShow, and here when the window comes back).
//
// It reaches into ghostty-web's private fields, which is why the package is
// pinned to an exact version. If those fields are not there (a different
// version), the library's own loop is left running.

import type { Terminal } from "ghostty-web";

interface Internals {
	animationFrameId?: number;
	wasmTerm?: { getCursor(): { y: number } };
	renderer?: { render(buffer: unknown, force: boolean, viewportY: number, term: unknown, scrollbarOpacity: number): void };
	viewportY: number;
	scrollbarOpacity?: number;
	lastCursorY?: number;
	cursorMoveEmitter?: { fire(): void };
}

export interface RenderDriver {
	/** Something changed: draw at full rate for a moment. */
	poke(): void;
	/** Repaint every cell (the colours changed, or it is back on screen), not just the rows that changed. */
	redraw(): void;
	dispose(): void;
}

/** How long to keep drawing every frame after the last sign of activity. */
const ACTIVE_MS = 400;
/** Idle redraw interval (cursor blink) while the terminal is on screen. */
const HEARTBEAT_MS = 250;

export function driveRendering(term: Terminal, host: HTMLElement): RenderDriver | null {
	const internals = term as unknown as Internals;
	if (!internals.renderer || !internals.wasmTerm || typeof internals.animationFrameId !== "number") return null;

	// Stop the library's loop: it only continues by rescheduling itself.
	cancelAnimationFrame(internals.animationFrameId);
	internals.animationFrameId = undefined;

	let frame = 0;
	let activeUntil = 0;
	let disposed = false;

	const draw = () => {
		const { renderer, wasmTerm } = internals;
		if (!renderer || !wasmTerm) return;
		renderer.render(wasmTerm, false, internals.viewportY, term, internals.scrollbarOpacity ?? 1);
		// Same bookkeeping as the original loop (feeds term.onCursorMove).
		const { y } = wasmTerm.getCursor();
		if (y !== internals.lastCursorY) {
			internals.lastCursorY = y;
			internals.cursorMoveEmitter?.fire();
		}
	};
	const hidden = () => host.offsetWidth === 0 || document.hidden;
	const loop = () => {
		frame = 0;
		if (disposed || hidden()) return;
		draw();
		if (performance.now() < activeUntil) frame = requestAnimationFrame(loop);
	};
	const schedule = () => {
		if (!frame && !disposed) frame = requestAnimationFrame(loop);
	};
	const poke = () => {
		activeUntil = performance.now() + ACTIVE_MS;
		schedule();
	};

	const heartbeat = setInterval(() => {
		if (!hidden()) schedule();
	}, HEARTBEAT_MS);
	const redraw = () => {
		const { renderer, wasmTerm } = internals;
		if (renderer && wasmTerm) renderer.render(wasmTerm, true, internals.viewportY, term, internals.scrollbarOpacity ?? 1);
		poke();
	};
	// The window was minimised or covered: nothing was drawn meanwhile.
	const onVisibility = () => {
		if (!hidden()) redraw();
	};
	document.addEventListener("visibilitychange", onVisibility);

	// Anything the user does over the terminal can change what it shows
	// (selection, link hover, scrollbar, typing).
	const events = ["keydown", "mousedown", "mousemove", "mouseup", "wheel", "focusin", "focusout"] as const;
	for (const name of events) host.addEventListener(name, poke, { passive: true });
	const subscriptions = [term.onScroll(poke), term.onResize(poke), term.onSelectionChange(poke)];
	poke();

	return {
		poke,
		redraw,
		dispose() {
			disposed = true;
			clearInterval(heartbeat);
			document.removeEventListener("visibilitychange", onVisibility);
			cancelAnimationFrame(frame);
			for (const name of events) host.removeEventListener(name, poke);
			for (const subscription of subscriptions) subscription.dispose();
		},
	};
}
