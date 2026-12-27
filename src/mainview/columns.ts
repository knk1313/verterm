// The side columns give way to the panes when the window is too narrow for
// all three: the file panel is hidden first, then the sidebar, and both come
// back when the window is wide enough again. One opened by hand while the
// window is narrow lies over the panes instead of pushing them out of it, until
// something is opened from it or the panes are clicked.

import { $ } from "./dom";

/** The narrowest a column may be, from the stylesheet's own setting (--sidebar-min, --filepanel-min, --stage-min). */
export function columnMin(name: "sidebar" | "filepanel" | "stage"): number {
	return Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue(`--${name}-min`)) || 0;
}

/** A side column's width as set by dragging its edge (or restored), else as laid out; null if unknown. */
export function columnWidth(column: HTMLElement): number | null {
	return Number.parseFloat(column.style.width) || column.offsetWidth || null;
}

/** The 1px resizer beside each side column. */
const RESIZER = 1;

/** A side column, by the name its element, classes and CSS settings use (#sidebar, .sidebar-hidden, --sidebar-min). */
type Column = "sidebar" | "filepanel";
const COLUMNS: readonly Column[] = ["sidebar", "filepanel"];
const hiddenClass = (column: Column) => `${column}-hidden`;
/** Opened by hand without room for it: laid over the panes, not beside them. */
const overlayClass = (column: Column) => `${column}-overlay`;

/** What the panes need in all: the setting, or this for each of two side by side (more than two are for a wide window anyway). */
const PANE_BESIDE = 210;

export interface Columns {
	/** The narrowest the panes may be with the split as it is now. */
	stageMin(): number;
	/** Look again whether the columns fit (the panes were split or joined). */
	fit(): void;
	/** Put away what lies over the panes: something was opened or picked under it. */
	stepAside(): void;
	/** Whether the person hid the column (as opposed to the window being too narrow): what to remember. */
	hiddenByUser(column: Column): boolean;
}

export function fitColumns(panesAcross: () => number): Columns {
	const body = document.body;
	/** Columns this module hid, to bring back when there is room again. */
	const autoHidden = new Set<Column>();

	const set = (name: string, on: boolean) => {
		if (body.classList.contains(name) !== on) body.classList.toggle(name, on);
	};
	const stageMin = () => Math.max(columnMin("stage"), Math.min(2, panesAcross()) * PANE_BESIDE);
	const shown = (column: Column) => !body.classList.contains(hiddenClass(column));

	/** Whether there is room for each column beside the panes in this width (the window's, less the rail). */
	const room = (width: number): Record<Column, boolean> => {
		const stage = stageMin();
		const sidebar = width >= columnMin("sidebar") + RESIZER + stage;
		// The file panel shares what the sidebar, if it is (or will be back) beside the panes, leaves.
		const besideSidebar = sidebar && (shown("sidebar") || autoHidden.has("sidebar")) ? columnMin("sidebar") + RESIZER : 0;
		return { sidebar, filepanel: width >= besideSidebar + columnMin("filepanel") + RESIZER + stage };
	};

	const fit = () => {
		$("columns").style.setProperty("--stage-need", `${stageMin()}px`);
		const fits = room($("columns").clientWidth);
		for (const column of COLUMNS) {
			if (!fits[column] && shown(column) && !body.classList.contains(overlayClass(column))) {
				autoHidden.add(column);
				set(hiddenClass(column), true);
			} else if (fits[column] && autoHidden.has(column)) {
				autoHidden.delete(column);
				set(hiddenClass(column), false);
			}
			set(overlayClass(column), !fits[column]);
		}
	};

	// The person showing a column (shortcut, button) that was hidden for them makes it theirs again.
	// (This module only ever shows a column after dropping it from autoHidden.) Either way the
	// room left for the others changed: fit again. fit() only changes classes that differ, so
	// the mutations it makes itself settle after one more pass.
	new MutationObserver(() => {
		for (const column of COLUMNS) {
			if (autoHidden.has(column) && shown(column)) autoHidden.delete(column);
		}
		fit();
	}).observe(body, { attributes: true, attributeFilter: ["class"] });

	// Observed rather than the window's "resize" event, which the WebView does
	// not always dispatch when the native window is resized.
	new ResizeObserver(fit).observe($("columns"));
	fit();
	const stepAside = (clicked = false) => {
		// Not from under the person's typing (a search, a name): what opened then was not picked there.
		if (!clicked && document.activeElement?.matches("#columns > :not(#stage) :is(input, textarea)")) return;
		for (const column of COLUMNS) {
			if (!shown(column) || !body.classList.contains(overlayClass(column))) continue;
			autoHidden.add(column);
			set(hiddenClass(column), true);
		}
	};
	$("stage").addEventListener("pointerdown", () => stepAside(true), { capture: true });
	return {
		stageMin,
		fit,
		stepAside,
		hiddenByUser: (column) => !shown(column) && !autoHidden.has(column),
	};
}
