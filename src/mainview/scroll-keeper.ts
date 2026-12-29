// Keeps the place someone reads at when what they read is moved in the page.
//
// An element taken out of the page and put back starts at its top again. That
// happens to a pane's tabs whenever the panes are split or joined (layout.ts
// builds the tree of splits anew), to a tab moved to another pane, and to the
// file tree when the workspace changes. So where each view was scrolled to is
// noted as it scrolls, and put back afterwards.

type Place = [top: number, left: number];

/** The scrolled elements of each view (a .tab-view or .tree), and where they were last. */
const places = new WeakMap<Element, Map<HTMLElement, Place>>();

/** Note every scroll in `host` (scroll events do not bubble, but they are captured). */
export function watchScroll(host: HTMLElement) {
	host.addEventListener(
		"scroll",
		(event) => {
			const el = event.target as HTMLElement;
			const view = el.closest?.(".tab-view, .tree");
			if (!view || el.clientHeight === 0) return; // hidden: it says 0 whatever its place
			let kept = places.get(view);
			if (!kept) places.set(view, (kept = new Map()));
			if (el.scrollTop === 0 && el.scrollLeft === 0) kept.delete(el);
			else kept.set(el, [el.scrollTop, el.scrollLeft]);
		},
		{ capture: true, passive: true },
	);
}

/** Put back what `view` was scrolled to, after it was moved in the page. It has to be on screen. */
export function restoreScroll(view: HTMLElement) {
	const kept = places.get(view);
	if (!kept) return;
	for (const [el, [top, left]] of kept) {
		if (!view.contains(el)) kept.delete(el);
		else if (el.scrollTop !== top || el.scrollLeft !== left) {
			el.scrollTop = top;
			el.scrollLeft = left;
		}
	}
}
