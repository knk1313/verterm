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
// Each frame also reads the screen from the WASM side once instead of once
// per row (see paintWithOneRead below).
//
// It reaches into ghostty-web's private fields, which is why the package is
// pinned to an exact version. If those fields are not there (a different
// version), the library's own loop is left running.

import type { Terminal } from "ghostty-web";

/** Minimal cell shape read from ghostty-web's viewport for cursor reflow repair. */
interface ViewportCell {
	codepoint: number;
	width: number;
}

/** The parts of ghostty-web's WASM terminal the renderer reads rows through. */
export interface WasmScreen {
	readonly cols: number;
	readonly rows: number;
	handle?: number;
	exports?: {
		ghostty_terminal_is_row_wrapped?: (handle: number, row: number) => number;
	};
	getCursor(): { x: number; y: number };
	update(): unknown;
	getViewport(): object[];
	getLine(y: number): object[] | null;
	resize?(cols: number, rows: number): void;
	write?(data: string | Uint8Array): void;
	isAlternateScreen?(): boolean;
	getMode?(mode: number, isAnsi?: boolean): boolean;
}

interface Internals {
	animationFrameId?: number;
	cols: number;
	rows: number;
	isOpen?: boolean;
	wasmTerm?: WasmScreen;
	renderer?: {
		cursorBlink?: boolean;
		resize?(cols: number, rows: number): void;
		render(buffer: unknown, force: boolean, viewportY: number, term: unknown, scrollbarOpacity: number): void;
	};
	viewportY: number;
	scrollbarOpacity?: number;
	lastCursorY?: number;
	cursorMoveEmitter?: { fire(): void };
	resizeEmitter?: { fire(size: { cols: number; rows: number }): void };
}

export interface RenderDriver {
	/** Something changed: draw at full rate for a moment. */
	poke(): void;
	/** Repaint every cell (the colours changed, or it is back on screen), not just the rows that changed. */
	redraw(): void;
	/** Whether a frame reads the screen once (paintWithOneRead); false if ghostty-web's internals changed. */
	readonly readsOnce: boolean;
	/** Whether Terminal.resize() is routed through the single-DPR / cursor-repaired path. */
	readonly resizeHooked: boolean;
	/** Frames drawn, and reads of the whole screen from the WASM side made while drawing them (for tests: one a frame at most). */
	stats(): { frames: number; reads: number };
	dispose(): void;
}

/** How long to keep drawing every frame after the last sign of activity. */
const ACTIVE_MS = 400;
/** Idle redraw interval (cursor blink) while the terminal is on screen. */
const HEARTBEAT_MS = 250;

/**
 * Reusable row views into ghostty-web's cellPool. getViewport() updates cell
 * objects inside the same cellPool array in place until a resize reallocates
 * it, and CanvasRenderer.render() reads each row synchronously within a single
 * frame without retaining references, so rows do not need per-frame cloning.
 */
interface RowSliceCache {
	cells: object[];
	cols: number;
	rows: number;
	slices: object[][];
}
const rowSliceCaches = new WeakMap<WasmScreen, RowSliceCache>();

function rowSlicesFor(screen: WasmScreen, cells: object[]): object[][] {
	const { cols, rows } = screen;
	const cached = rowSliceCaches.get(screen);
	if (cached && cached.cells === cells && cached.cols === cols && cached.rows === rows) return cached.slices;
	const slices: object[][] = new Array(rows);
	for (let y = 0; y < rows; y++) {
		const start = y * cols;
		slices[y] = cells.slice(start, start + cols);
	}
	rowSliceCaches.set(screen, { cells, cols, rows, slices });
	return slices;
}

/**
 * ghostty-web 0.4.0's getLine(y) asks the WASM side for the whole screen and
 * turns every cell of every row into an object, then keeps one row. Its
 * renderer calls getLine for each row it draws (and for every row while the
 * pointer moves over a link), so a full repaint of a 200x60 terminal read
 * the screen 60 times (`bun scripts/bench-render.ts` measures it: on the
 * Linux machine this was written on, 21 ms a frame against 1.3 ms with one
 * read).
 * With a few terminals printing at once that filled the frame and held up
 * typing and scrolling.
 *
 * Nothing writes to the terminal while a frame is drawn, so the first row
 * asked for reads the screen and the rest are read from cached row slices of
 * that viewport without cloning every cell. Outside a frame getLine is the
 * library's own again (its result is always current).
 * Returns false, painting the library's way, if those internals are missing.
 */
export function paintWithOneRead(screen: WasmScreen, paint: () => void): boolean {
	if (typeof screen.getViewport !== "function" || typeof screen.update !== "function" || Object.hasOwn(screen, "getLine")) {
		paint();
		return false;
	}
	let slices: object[][] | null = null;
	(screen as { getLine: WasmScreen["getLine"] }).getLine = (y) => {
		if (y < 0 || y >= screen.rows) return null;
		if (!slices) {
			screen.update();
			slices = rowSlicesFor(screen, screen.getViewport());
		}
		return slices[y] ?? null;
	};
	try {
		paint();
	} finally {
		// Back to the prototype's method.
		delete (screen as { getLine?: unknown }).getLine;
	}
	return true;
}

/**
 * ghostty-web 0.4.0's WASM `resize()` misplaces the cursor when narrowing a
 * normal-screen terminal reflows long lines (especially wide CJK text or a
 * wrapped prompt line): the cursor stays on an earlier wrapped row or jumps to
 * the wrong column, so subsequent relative-cursor TUI redraws overwrite prior
 * reflowed lines and leave stale fragments on screen.
 *
 * This simulates wrapping only the cursor's own logical line at `newCols`
 * before resizing, then verifies the post-resize cursor stays inside that same
 * logical line and moves it with CUP if WASM misplaced it.
 */
export function resizeWithCursorRepair(
	screen: WasmScreen,
	newCols: number,
	newRows: number,
	readViewport: () => object[] = () => screen.getViewport(),
): void {
	const oldCols = screen.cols;
	const isRowWrappedFn = screen.exports?.ghostty_terminal_is_row_wrapped;
	const handle = screen.handle;
	const canRepair =
		newCols < oldCols &&
		typeof handle === "number" &&
		typeof isRowWrappedFn === "function" &&
		typeof screen.write === "function" &&
		!screen.isAlternateScreen?.() &&
		!screen.getMode?.(6, false);

	let repair: { rowInLine: number; col: number } | null = null;
	if (canRepair) {
		const isWrapped = (y: number) => Boolean(isRowWrappedFn(handle, y));
		screen.update();
		const cur = screen.getCursor();
		if (cur.y >= 0 && cur.y < screen.rows && cur.x >= 0) {
			let startY = cur.y;
			while (startY > 0 && isWrapped(startY)) startY--;
			// Skip if the logical line's start is already above row 0 (in scrollback).
			if (!(startY === 0 && isWrapped(0))) {
				const cells = readViewport() as ViewportCell[];
				if (cells.length >= (cur.y + 1) * oldCols) {
					// Ghostty does not wrap unwritten trailing cells (codepoint === 0);
					// written spaces (codepoint === 32) and wide-char continuations (width === 0) do wrap.
					const cursorRowStart = cur.y * oldCols;
					let lastWritten = 0;
					for (let x = 0; x < oldCols; x++) {
						const cell = cells[cursorRowStart + x]!;
						if (cell.codepoint !== 0 || cell.width === 0) {
							lastWritten = Math.max(lastWritten, x + (cell.width === 2 ? 2 : 1));
						}
					}
					let rowInLine = 0;
					let col = 0;
					for (let y = startY; y <= cur.y; y++) {
						const rowStart = y * oldCols;
						const limit = y === cur.y ? Math.min(cur.x, lastWritten) : oldCols;
						for (let x = 0; x < limit; x++) {
							const cell = cells[rowStart + x]!;
							if (cell.width === 0) continue;
							const w = cell.width === 2 ? 2 : 1;
							if (col + w > newCols) {
								rowInLine++;
								col = 0;
							}
							col += w;
						}
					}
					if (cur.x > lastWritten) {
						col = Math.min(newCols - 1, col + (cur.x - lastWritten));
					} else if (col >= newCols) {
						col = newCols - 1;
					}
					repair = { rowInLine, col };
				}
			}
		}
	}

	const oldRows = screen.rows;
	if (newCols !== oldCols && newRows !== oldRows) {
		// Guard against libghostty's simultaneous multi-axis shrink integer underflow
		// (#12905: self.rows - cursor.y - 1 when cursor.y >= newRows): clamp rows
		// first so cursor.y is inside newRows before resizeCols reflows columns.
		screen.resize?.(oldCols, newRows);
	}
	screen.resize?.(newCols, newRows);

	if (repair && typeof handle === "number" && typeof isRowWrappedFn === "function" && typeof screen.write === "function") {
		const isWrapped = (y: number) => Boolean(isRowWrappedFn(handle, y));
		screen.update();
		const raw = screen.getCursor();
		if (raw.y < 0 || raw.y >= newRows) return;
		let lineStartAfter = raw.y;
		while (lineStartAfter > 0 && isWrapped(lineStartAfter)) lineStartAfter--;
		if (lineStartAfter === 0 && isWrapped(0)) return;
		const targetY = lineStartAfter + repair.rowInLine;
		const targetX = repair.col;
		if (targetY < 0 || targetY >= newRows) return;
		// Verify every wrapped row stays within the same logical line so we never jump lines.
		for (let y = lineStartAfter + 1; y <= targetY; y++) {
			if (!isWrapped(y)) return;
		}
		if (raw.x !== targetX || raw.y !== targetY) {
			screen.write(`\x1b[${targetY + 1};${targetX + 1}H`);
		}
	}
}

export function driveRendering(term: Terminal, host: HTMLElement): RenderDriver | null {
	const internals = term as unknown as Internals;
	if (!internals.renderer || !internals.wasmTerm || typeof internals.animationFrameId !== "number") return null;

	// Stop the library's loop: it only continues by rescheduling itself.
	cancelAnimationFrame(internals.animationFrameId);
	internals.animationFrameId = undefined;

	const hookedScreen = internals.wasmTerm;
	const originalGetViewport = typeof hookedScreen.getViewport === "function" && !Object.hasOwn(hookedScreen, "getViewport") ? hookedScreen.getViewport : null;
	const originalGetLine = typeof hookedScreen.getLine === "function" && !Object.hasOwn(hookedScreen, "getLine") ? hookedScreen.getLine : null;
	const canHookOnce = Boolean(originalGetViewport && originalGetLine && typeof hookedScreen.update === "function");

	let frame = 0;
	let activeUntil = 0;
	let disposed = false;
	let readsOnce = canHookOnce || typeof hookedScreen.getViewport === "function";
	let frames = 0;
	let reads = 0;
	let inFrame = false;
	let frameSlices: object[][] | null = null;

	// Install the viewport/line wrappers once instead of mutating and deleting
	// own properties on every frame (which forces dictionary mode in WebKit JSC).
	if (canHookOnce && originalGetViewport && originalGetLine) {
		(hookedScreen as { getViewport: WasmScreen["getViewport"] }).getViewport = function (this: WasmScreen) {
			if (inFrame) reads++;
			return originalGetViewport.call(this);
		};
		(hookedScreen as { getLine: WasmScreen["getLine"] }).getLine = function (this: WasmScreen, y: number) {
			if (!inFrame) return originalGetLine.call(this, y);
			if (y < 0 || y >= this.rows) return null;
			if (!frameSlices) {
				this.update();
				frameSlices = rowSlicesFor(this, this.getViewport());
			}
			return frameSlices[y] ?? null;
		};
	}

	const paint = (force: boolean) => {
		const { renderer, wasmTerm } = internals;
		if (!renderer || !wasmTerm) return;
		frames++;
		if (canHookOnce && wasmTerm === hookedScreen) {
			inFrame = true;
			frameSlices = null;
			try {
				renderer.render(wasmTerm, force, internals.viewportY, term, internals.scrollbarOpacity ?? 1);
				readsOnce = true;
			} finally {
				inFrame = false;
				frameSlices = null;
			}
			return;
		}
		// Fallback if wasmTerm was replaced after attach.
		const original = wasmTerm.getViewport;
		const counting = typeof original === "function" && !Object.hasOwn(wasmTerm, "getViewport");
		if (counting) {
			(wasmTerm as { getViewport: WasmScreen["getViewport"] }).getViewport = function (this: WasmScreen) {
				reads++;
				return original.call(this);
			};
		}
		try {
			readsOnce = paintWithOneRead(wasmTerm, () => renderer.render(wasmTerm, force, internals.viewportY, term, internals.scrollbarOpacity ?? 1));
		} finally {
			if (counting) delete (wasmTerm as { getViewport?: unknown }).getViewport;
		}
	};

	// ghostty-web 0.4.0's Terminal.resize() calls renderer.resize (DPR-scaled),
	// immediately clobbers canvas.width to 1x DPR, then invokes renderer.render()
	// outside our one-read frame wrapper (triggering a 3rd canvas resize and
	// 60 full WASM reads synchronously on every split). Replace it with a single
	// DPR resize, cursor-reflow repair, and one-read paint.
	const canHookResize =
		typeof internals.wasmTerm.resize === "function" &&
		typeof internals.renderer.resize === "function" &&
		typeof internals.resizeEmitter?.fire === "function" &&
		!Object.hasOwn(term, "resize");
	if (canHookResize) {
		(term as { resize: Terminal["resize"] }).resize = (cols: number, rows: number) => {
			if (!internals.isOpen || (cols === internals.cols && rows === internals.rows)) return;
			const { wasmTerm, renderer } = internals;
			if (!wasmTerm || !renderer) return;
			internals.cols = cols;
			internals.rows = rows;
			const rawViewport =
				wasmTerm === hookedScreen && originalGetViewport
					? () => originalGetViewport.call(wasmTerm)
					: () => wasmTerm.getViewport();
			resizeWithCursorRepair(wasmTerm, cols, rows, rawViewport);
			renderer.resize?.(cols, rows);
			internals.resizeEmitter?.fire({ cols, rows });
			paint(true);
		};
	}

	const draw = () => {
		const { wasmTerm } = internals;
		if (!wasmTerm) return;
		paint(false);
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
		if (!hidden() && internals.renderer?.cursorBlink !== false) schedule();
	}, HEARTBEAT_MS);
	const redraw = () => {
		paint(true);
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
		get readsOnce() {
			return readsOnce;
		},
		get resizeHooked() {
			return canHookResize;
		},
		stats: () => ({ frames, reads }),
		dispose() {
			disposed = true;
			clearInterval(heartbeat);
			document.removeEventListener("visibilitychange", onVisibility);
			cancelAnimationFrame(frame);
			for (const name of events) host.removeEventListener(name, poke);
			for (const subscription of subscriptions) subscription.dispose();
			if (canHookResize) delete (term as { resize?: unknown }).resize;
			if (canHookOnce) {
				delete (hookedScreen as { getViewport?: unknown }).getViewport;
				delete (hookedScreen as { getLine?: unknown }).getLine;
			}
		},
	};
}
