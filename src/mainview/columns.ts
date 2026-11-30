// The side columns give way to the panes when the window is too narrow for
// all three: the file panel is hidden first, then the sidebar, and both come
// back when the window is wide enough again. One opened by hand while the
// window is narrow lies over the panes instead of pushing them out of it.

/** The narrowest each column can be (keep in step with index.css). */
const SIDEBAR_MIN = 170;
const PANEL_MIN = 210;
const STAGE_MIN = 300;
/** The 1px resizer beside each side column. */
const RESIZER = 1;

type Column = "sidebar" | "panel";
const HIDDEN: Record<Column, string> = { sidebar: "sidebar-hidden", panel: "filepanel-hidden" };
const OVERLAY: Record<Column, string> = { sidebar: "sidebar-overlay", panel: "filepanel-overlay" };

export interface Columns {
	/** Whether the person hid the column (as opposed to the window being too narrow): what to remember. */
	hiddenByUser(column: Column): boolean;
}

export function fitColumns(): Columns {
	const body = document.body;
	/** Columns this module hid, to bring back when there is room again. */
	const autoHidden = new Set<Column>();

	const set = (name: string, on: boolean) => {
		if (body.classList.contains(name) !== on) body.classList.toggle(name, on);
	};
	const shown = (column: Column) => !body.classList.contains(HIDDEN[column]);

	const fit = () => {
		const width = window.innerWidth;
		const roomForSidebar = width >= SIDEBAR_MIN + RESIZER + STAGE_MIN;
		const sidebarWidth = (roomForSidebar && (shown("sidebar") || autoHidden.has("sidebar")) ? SIDEBAR_MIN + RESIZER : 0);
		const roomForPanel = width >= sidebarWidth + PANEL_MIN + RESIZER + STAGE_MIN;
		for (const [column, room] of [["sidebar", roomForSidebar], ["panel", roomForPanel]] as const) {
			if (!room && shown(column) && !body.classList.contains(OVERLAY[column])) {
				autoHidden.add(column);
				set(HIDDEN[column], true);
			} else if (room && autoHidden.has(column)) {
				autoHidden.delete(column);
				set(HIDDEN[column], false);
			}
			// Opened by hand without room for it: over the panes, not beside them.
			set(OVERLAY[column], !room);
		}
	};

	// The person showing a column (shortcut, button) that was hidden for them makes it theirs again.
	// (This module only ever shows a column after dropping it from autoHidden.) Either way the
	// room left for the others changed: fit again. fit() only changes classes that differ, so
	// the mutations it makes itself settle after one more pass.
	new MutationObserver(() => {
		for (const column of ["sidebar", "panel"] as const) {
			if (autoHidden.has(column) && shown(column)) autoHidden.delete(column);
		}
		fit();
	}).observe(body, { attributes: true, attributeFilter: ["class"] });

	// Observed rather than the window's "resize" event, which the WebView does
	// not always dispatch when the native window is resized.
	new ResizeObserver(fit).observe(document.documentElement);
	fit();
	return {
		hiddenByUser: (column) => !shown(column) && !autoHidden.has(column),
	};
}
