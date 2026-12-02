import type { Terminal } from "ghostty-web";

/** Mouse reports reach the program only with tracking on and in SGR form (1006): the only form verTerm sends. */
const reporting = (term: Terminal) => term.hasMouseTracking() && term.getMode(1006);

/** The 1-based cell under a point, clamped to the grid (a drag may leave the terminal). */
function cellAt(term: Terminal, host: HTMLElement, clientX: number, clientY: number): { column: number; row: number } | null {
	const canvas = host.querySelector("canvas");
	if (!canvas) return null;
	const bounds = canvas.getBoundingClientRect();
	const charWidth = term.renderer?.charWidth ?? 8;
	const charHeight = term.renderer?.charHeight ?? 16;
	return {
		column: Math.max(1, Math.min(term.cols, Math.floor((clientX - bounds.left) / charWidth) + 1)),
		row: Math.max(1, Math.min(term.rows, Math.floor((clientY - bounds.top) / charHeight) + 1)),
	};
}

export function attachMouseWheelReporting(term: Terminal, host: HTMLElement, send: (data: string) => void): () => void {
	let accumulatedDeltaY = 0;
	const handler = (event: WheelEvent) => {
		if (!reporting(term)) {
			accumulatedDeltaY = 0;
			return false;
		}
		if (event.deltaY === 0) return false;

		const cell = cellAt(term, host, event.clientX, event.clientY);
		if (!cell) return true;
		accumulatedDeltaY += event.deltaY;
		const direction = Math.sign(accumulatedDeltaY);
		const pending = Math.floor(Math.abs(accumulatedDeltaY) / 33);
		const count = Math.min(5, pending);
		const button = direction < 0 ? 64 : 65;
		for (let i = 0; i < count; i++) send(`\x1b[<${button};${cell.column};${cell.row}M`);
		accumulatedDeltaY = pending > count ? 0 : accumulatedDeltaY - direction * count * 33;
		return true;
	};

	term.attachCustomWheelEventHandler(handler);
	return () => term.attachCustomWheelEventHandler(undefined);
}

/**
 * The left button, for a program that tracks the mouse (Issue #60): press,
 * drag and release go to it as SGR reports instead of starting ghostty-web's
 * own selection. Claude Code's fullscreen mode selects text itself this way:
 * its view holds more than the screen, so only it can scroll while a drag
 * reaches the edge, and it copies the selection itself. Shift+drag keeps the
 * terminal's own selection (what Claude Code tells users to hold); Cmd or
 * Ctrl with a click is left to the links.
 */
export function attachMouseButtonReporting(term: Terminal, host: HTMLElement, send: (data: string) => void, focus: () => void): () => void {
	let last: string | null = null;
	const modifiers = (event: MouseEvent) => (event.altKey ? 8 : 0);
	const report = (event: MouseEvent, button: number, release: boolean) => {
		const cell = cellAt(term, host, event.clientX, event.clientY);
		if (!cell) return;
		const position = `${cell.column};${cell.row}`;
		// Motion within one cell says nothing new.
		if (button & 32 && position === last) return;
		last = position;
		send(`\x1b[<${button | modifiers(event)};${position}${release ? "m" : "M"}`);
	};
	const move = (event: MouseEvent) => {
		// The program stopped tracking (or ended) mid-drag: what comes next is not for it.
		if (!reporting(term)) return stopDrag();
		// Released where no mouseup reached the window (another app): end the drag here.
		if ((event.buttons & 1) === 0) return up(event);
		// Motion is reported only when the program asked for it (1002: while a button is held, 1003: always).
		if (term.getMode(1002) || term.getMode(1003)) report(event, 32, false);
	};
	const up = (event: MouseEvent) => {
		if (event.button !== 0) return;
		stopDrag();
		if (reporting(term)) report(event, 0, true);
	};
	const stopDrag = () => {
		window.removeEventListener("mousemove", move, true);
		window.removeEventListener("mouseup", up, true);
		last = null;
	};
	const down = (event: MouseEvent) => {
		// Cmd (macOS) and Ctrl (Windows, Linux) with a click open a path or link (terminal-links.ts).
		if (event.button !== 0 || event.shiftKey || event.metaKey || event.ctrlKey || !reporting(term)) return;
		// Only on the grid: not the scrollbar, link tooltips or anything else in the host.
		if (!(event.target instanceof HTMLCanvasElement)) return;
		// Capture on the host runs before the canvas's own listeners (the selection), which are skipped.
		// The pane's focus listens on an ancestor in the capture phase, so it has already run.
		event.stopPropagation();
		event.preventDefault();
		// The canvas's own mousedown, skipped here, would have cleared an earlier selection of the terminal's.
		term.clearSelection();
		focus();
		stopDrag();
		report(event, 0, false);
		// On the window, so a drag that leaves the terminal (or the window) keeps reporting and ends.
		window.addEventListener("mousemove", move, true);
		window.addEventListener("mouseup", up, true);
	};
	host.addEventListener("mousedown", down, true);
	return () => {
		host.removeEventListener("mousedown", down, true);
		stopDrag();
	};
}
