// Pure commit-graph lane layout and SVG rail rendering for the Git panel.

import type { GitCommit } from "../shared/config";

export interface GraphLane {
	col: number;
	color: number;
}

export interface GraphEdge {
	from: number;
	to: number;
	color: number;
}

export interface GraphRow {
	commit: GitCommit;
	col: number;
	color: number;
	/** Active lanes entering the top half of this row (excluding incoming merges into `col`). */
	inLanes: GraphLane[];
	/** Active lanes leaving the bottom half of this row (for continuation rows below). */
	outLanes: GraphLane[];
	/** Curves from upper lanes converging into this commit's dot. */
	mergeIn: GraphEdge[];
	/** Curves from this commit's dot branching out to parent lanes below. */
	branchOut: GraphEdge[];
	/** True when this commit has a parent below (draws the lower stem from the dot). */
	hasParent: boolean;
	/** True when an upper lane connects straight into this commit's dot. */
	hasChild: boolean;
	/** Number of columns active on this row (so text hugs this row's active lanes with no wasted gap). */
	rowCols: number;
}

export interface GraphLayout {
	rows: GraphRow[];
	maxCols: number;
}

const LANE_COLORS = 6;
const LANE_WIDTH = 10;
const ROW_HEIGHT = 22;
const SVG_NS = "http://www.w3.org/2000/svg";

interface ActiveSlot {
	hash: string;
	color: number;
}

/**
 * Assign lanes and branch/merge connectors to topologically sorted commits.
 * Mainline first-parents stay on the same column so linear history stays straight.
 */
export function computeGraphLayout(commits: GitCommit[]): GraphLayout {
	const slots: (ActiveSlot | null)[] = [];
	let nextColor = 0;
	let maxCols = 1;
	const rows: GraphRow[] = [];

	const allocate = (hash: string, preferredColor?: number): { col: number; color: number } => {
		const color = preferredColor ?? nextColor++ % LANE_COLORS;
		const free = slots.indexOf(null);
		if (free >= 0) {
			slots[free] = { hash, color };
			return { col: free, color };
		}
		slots.push({ hash, color });
		return { col: slots.length - 1, color };
	};

	const trimTrailing = () => {
		while (slots.length > 0 && slots[slots.length - 1] === null) slots.pop();
	};

	for (const commit of commits) {
		// Find all active slots expecting this commit (multiple slots = branches converging here).
		const matching: number[] = [];
		for (let i = 0; i < slots.length; i++) {
			if (slots[i]?.hash === commit.hash) matching.push(i);
		}

		let col: number;
		let color: number;
		const hasChild = matching.length > 0;
		const mergeIn: GraphEdge[] = [];

		if (matching.length > 0) {
			col = matching[0]!;
			color = slots[col]!.color;
			for (let k = 1; k < matching.length; k++) {
				const from = matching[k]!;
				mergeIn.push({ from, to: col, color: slots[from]!.color });
				slots[from] = null;
			}
		} else {
			const created = allocate(commit.hash);
			col = created.col;
			color = created.color;
		}

		const inLanes: GraphLane[] = [];
		for (let i = 0; i < slots.length; i++) {
			if (slots[i] && i !== col) inLanes.push({ col: i, color: slots[i]!.color });
		}

		const branchOut: GraphEdge[] = [];
		const [firstParent, ...extraParents] = commit.parents;
		if (firstParent) {
			// If another lane is already waiting for the first parent, merge into it.
			const existing = slots.findIndex((slot, i) => i !== col && slot?.hash === firstParent);
			if (existing >= 0) {
				branchOut.push({ from: col, to: existing, color });
				slots[col] = null;
			} else {
				slots[col] = { hash: firstParent, color };
			}
		} else {
			slots[col] = null;
		}

		for (const parent of extraParents) {
			const existing = slots.findIndex((slot) => slot?.hash === parent);
			if (existing >= 0) {
				branchOut.push({ from: col, to: existing, color: slots[existing]!.color });
			} else {
				const created = allocate(parent);
				branchOut.push({ from: col, to: created.col, color: created.color });
			}
		}

		trimTrailing();
		const outLanes: GraphLane[] = [];
		for (let i = 0; i < slots.length; i++) {
			if (slots[i]) outLanes.push({ col: i, color: slots[i]!.color });
		}

		let rowMaxCol = col;
		for (const lane of inLanes) if (lane.col > rowMaxCol) rowMaxCol = lane.col;
		for (const lane of outLanes) if (lane.col > rowMaxCol) rowMaxCol = lane.col;
		for (const edge of mergeIn) rowMaxCol = Math.max(rowMaxCol, edge.from, edge.to);
		for (const edge of branchOut) rowMaxCol = Math.max(rowMaxCol, edge.from, edge.to);
		const rowCols = rowMaxCol + 1;

		maxCols = Math.max(maxCols, rowCols);
		rows.push({
			commit,
			col,
			color,
			inLanes,
			outLanes,
			mergeIn,
			branchOut,
			hasParent: Boolean(firstParent && slots[col]?.hash === firstParent),
			hasChild,
			rowCols,
		});
	}

	return { rows, maxCols };
}

function el(tag: string, attrs: Record<string, string | number>): SVGElement {
	const node = document.createElementNS(SVG_NS, tag);
	for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
	return node;
}

const laneX = (col: number) => Math.round(col * LANE_WIDTH + LANE_WIDTH / 2 + 2);

/** SVG commit-graph cell for one commit row (hollow ring for HEAD, filled dot for others). */
export function renderGraphRail(row: GraphRow, isHead: boolean): SVGSVGElement {
	const width = Math.max(1, row.rowCols) * LANE_WIDTH + 4;
	const midY = ROW_HEIGHT / 2;
	const svg = el("svg", {
		class: "git-graph-rail",
		viewBox: `0 0 ${width} ${ROW_HEIGHT}`,
		width,
		height: ROW_HEIGHT,
		"aria-hidden": "true",
	}) as SVGSVGElement;

	// Pass-through lanes (vertical lines across the row).
	const outSet = new Set(row.outLanes.map((lane) => lane.col));
	for (const lane of row.inLanes) {
		const x = laneX(lane.col);
		const y2 = outSet.has(lane.col) ? ROW_HEIGHT : midY;
		svg.append(el("line", { class: `git-lane-${lane.color}`, x1: x, y1: 0, x2: x, y2 }));
	}

	// Converging incoming branches into this commit.
	for (const edge of row.mergeIn) {
		const x1 = laneX(edge.from);
		const x2 = laneX(edge.to);
		svg.append(el("path", { class: `git-lane-${edge.color}`, d: `M ${x1} 0 C ${x1} ${midY * 0.72}, ${x2} ${midY * 0.28}, ${x2} ${midY}` }));
	}

	// Outgoing branches to parents below.
	for (const edge of row.branchOut) {
		const x1 = laneX(edge.from);
		const x2 = laneX(edge.to);
		svg.append(el("path", { class: `git-lane-${edge.color}`, d: `M ${x1} ${midY} C ${x1} ${midY + midY * 0.72}, ${x2} ${midY + midY * 0.28}, ${x2} ${ROW_HEIGHT}` }));
	}

	const cx = laneX(row.col);
	if (row.hasChild) svg.append(el("line", { class: `git-lane-${row.color}`, x1: cx, y1: 0, x2: cx, y2: midY }));
	if (row.hasParent) svg.append(el("line", { class: `git-lane-${row.color}`, x1: cx, y1: midY, x2: cx, y2: ROW_HEIGHT }));

	svg.append(
		el("circle", {
			class: `git-dot git-lane-${row.color}${isHead ? " head" : ""}`,
			cx,
			cy: midY,
			r: isHead ? 3.5 : 2.8,
		}),
	);
	return svg;
}

/** Vertical continuation rails drawn beside expanded commit file rows. */
export function renderContinuationRail(row: GraphRow): SVGSVGElement {
	let cols = 1;
	for (const lane of row.outLanes) if (lane.col + 1 > cols) cols = lane.col + 1;
	const width = cols * LANE_WIDTH + 4;
	const svg = el("svg", {
		class: "git-graph-rail",
		viewBox: `0 0 ${width} ${ROW_HEIGHT}`,
		width,
		height: ROW_HEIGHT,
		"aria-hidden": "true",
	}) as SVGSVGElement;
	for (const lane of row.outLanes) {
		const x = laneX(lane.col);
		svg.append(el("line", { class: `git-lane-${lane.color}`, x1: x, y1: 0, x2: x, y2: ROW_HEIGHT }));
	}
	return svg;
}
