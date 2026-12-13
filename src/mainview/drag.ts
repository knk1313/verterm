// Dragging with the pointer. Two kinds:
// - dragHandle: a resizer between two boxes (sidebar edge, split divider), which
//   also takes the arrow keys.
// - trackDrag: an item (a tab, a workspace row) carried somewhere else. A ghost
//   label follows the pointer and a marker shows where it would land. Pointer
//   events rather than HTML drag-and-drop, which the embedded WebViews do not
//   deliver reliably. What counts as a target, and what a drop does, is up to
//   the caller.

import { h } from "./dom";
import { overlayClosed, overlayOpened } from "./overlay";

/** How far one arrow key press moves a handle (px). */
const KEY_STEP = 16;

/**
 * Turn `handle` into a drag handle. `start` runs on mouse-down and returns the
 * callback that receives the pointer offset (px, along `axis`) while dragging.
 * The handle also takes the keyboard: Tab to it, then the arrow keys along
 * `axis` move it by KEY_STEP.
 */
export function dragHandle(handle: HTMLElement, axis: "x" | "y", start: () => (delta: number) => void) {
	handle.tabIndex = 0;
	handle.setAttribute("role", "separator");
	// A handle that moves along x is a vertical line.
	handle.setAttribute("aria-orientation", axis === "x" ? "vertical" : "horizontal");
	handle.addEventListener("keydown", (event) => {
		const keys = axis === "x" ? ["ArrowLeft", "ArrowRight"] : ["ArrowUp", "ArrowDown"];
		const direction = keys.indexOf(event.key);
		if (direction < 0) return;
		event.preventDefault();
		start()(direction === 0 ? -KEY_STEP : KEY_STEP);
	});
	handle.addEventListener("mousedown", (down) => {
		down.preventDefault();
		const onMove = start();
		const classes = ["resizing", axis === "x" ? "resizing-col" : "resizing-row"];
		document.body.classList.add(...classes);
		handle.classList.add("dragging");
		let rafId = 0;
		let pendingDelta: number | null = null;
		const flush = () => {
			rafId = 0;
			if (pendingDelta === null) return;
			const delta = pendingDelta;
			pendingDelta = null;
			onMove(delta);
		};
		const move = (event: MouseEvent) => {
			// Released outside the window, where its mouseup never arrives: stop where it is.
			if ((event.buttons & 1) === 0) return up();
			pendingDelta = axis === "x" ? event.clientX - down.clientX : event.clientY - down.clientY;
			if (!rafId) rafId = requestAnimationFrame(flush);
		};
		const up = () => {
			if (rafId) {
				cancelAnimationFrame(rafId);
				rafId = 0;
			}
			flush();
			document.body.classList.remove(...classes);
			handle.classList.remove("dragging");
			window.removeEventListener("mousemove", move);
			window.removeEventListener("mouseup", up);
			window.removeEventListener("blur", up);
			// Notify deferred ResizeObservers (terminals) to refit once at the settled size.
			window.dispatchEvent(new Event("verterm-resize-end"));
		};
		window.addEventListener("mousemove", move);
		window.addEventListener("mouseup", up);
		window.addEventListener("blur", up);
	});
}

/** How far the pointer must travel before a press becomes a drag (px). */
const DRAG_THRESHOLD = 6;
/** Dropping within this fraction of a box's edge means that edge; the rest is the middle. */
const EDGE_ZONE = 0.28;

export type DropSide = "left" | "right" | "top" | "bottom" | "center";

export interface PointerDrag<Target> {
	/** What the ghost shows (read when the drag starts). */
	label(): { icon: string; title: string };
	/** What a drop at this point would do, or null for "nothing". */
	targetAt(x: number, y: number): Target | null;
	/** The area to highlight for a target; `bar` draws it as a thin insertion line. */
	marker(target: Target): { box: DOMRect; bar: boolean };
	drop(target: Target): void;
}

/** Which part of `rect` the point is over: an edge zone, or the middle. */
export function dropSide(rect: DOMRect, x: number, y: number): DropSide {
	const distances = {
		left: (x - rect.left) / rect.width,
		right: (rect.right - x) / rect.width,
		top: (y - rect.top) / rect.height,
		bottom: (rect.bottom - y) / rect.height,
	};
	const [nearest, distance] = (Object.entries(distances) as [keyof typeof distances, number][]).sort((a, b) => a[1] - b[1])[0]!;
	return distance < EDGE_ZONE ? nearest : "center";
}

/** The half of `rect` on that side (all of it for the middle). */
export function sideBox(rect: DOMRect, side: DropSide): DOMRect {
	const half = { left: [0, 0, 0.5, 1], right: [0.5, 0, 0.5, 1], top: [0, 0, 1, 0.5], bottom: [0, 0.5, 1, 0.5], center: [0, 0, 1, 1] }[side] as [number, number, number, number];
	return new DOMRect(rect.left + rect.width * half[0], rect.top + rect.height * half[1], rect.width * half[2], rect.height * half[3]);
}

/** Follow the pointer from a mouse-down on an item until the button is released (Esc cancels). */
export function trackDrag<Target>(down: MouseEvent, drag: PointerDrag<Target>) {
	let ghost: HTMLElement | null = null;
	let marker: HTMLElement | null = null;
	let target: Target | null = null;
	let cancelled = false;
	const endDrag = () => {
		ghost?.remove();
		marker?.remove();
		document.body.classList.remove("drag-active");
		overlayClosed();
	};
	const cancel = () => {
		if (!ghost || cancelled) return;
		cancelled = true;
		target = null;
		endDrag();
	};
	const stop = () => {
		window.removeEventListener("mousemove", move, true);
		window.removeEventListener("mouseup", up, true);
		window.removeEventListener("keydown", key, true);
		window.removeEventListener("blur", lost);
	};
	/** The button went up where this window could not see it (outside it, or the app lost the pointer): drop nothing. */
	const lost = () => {
		cancel();
		stop();
	};
	const move = (event: MouseEvent) => {
		if ((event.buttons & 1) === 0) return lost();
		if (cancelled) return;
		if (!ghost) {
			if (Math.hypot(event.clientX - down.clientX, event.clientY - down.clientY) < DRAG_THRESHOLD) return;
			const { icon, title } = drag.label();
			ghost = document.body.appendChild(h("div.drag-ghost", null, h("span.tab-icon", { html: icon }), h("span.drag-ghost-title", null, title)));
			marker = document.body.appendChild(h("div.drag-marker", { hidden: true }));
			document.body.classList.add("drag-active");
			overlayOpened(); // native browser views would swallow the pointer
		}
		ghost.style.left = `${event.clientX + 12}px`;
		ghost.style.top = `${event.clientY + 10}px`;
		target = drag.targetAt(event.clientX, event.clientY);
		if (!marker) return;
		marker.hidden = !target;
		if (!target) return;
		const { box, bar } = drag.marker(target);
		marker.classList.toggle("bar", bar);
		Object.assign(marker.style, { left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px` });
	};
	const key = (event: KeyboardEvent) => {
		if (event.key !== "Escape" || !ghost || cancelled) return;
		// Not to the terminal or a dialog under the pointer: the key was for the drag.
		event.preventDefault();
		event.stopPropagation();
		cancel();
	};
	const up = () => {
		stop();
		if (!ghost) return; // a click, not a drag
		if (!cancelled) endDrag();
		// The click that ends a drag (or a cancelled one) must not also activate whatever is under it.
		const swallow = (click: MouseEvent) => click.stopPropagation();
		window.addEventListener("click", swallow, true);
		setTimeout(() => window.removeEventListener("click", swallow, true), 0);
		if (target) drag.drop(target);
	};
	window.addEventListener("mousemove", move, true);
	window.addEventListener("mouseup", up, true);
	window.addEventListener("keydown", key, true);
	window.addEventListener("blur", lost);
}
