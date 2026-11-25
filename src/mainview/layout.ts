// One workspace's pane layout: a binary tree of splits whose leaves are panes,
// each pane holding a strip of tabs (terminals and file previews).

import type { LayoutState, TabState } from "../shared/config";
import { h, iconButton } from "./dom";
import { dragHandle } from "./drag";
import { contextMenu, copyText, type MenuItem, toast } from "./overlay";

/** The tab being dragged, if any (tabs can only move within their own workspace). */
let dragged: { layout: PaneLayout; view: TabView } | null = null;
import { icons } from "./icons";

export interface TabView {
	kind: "terminal" | "markdown" | "pdf" | "image" | "text" | "diff" | "browser";
	title: string;
	icon: string;
	/** Root-relative path for file tabs. */
	path?: string;
	/** Identity used to avoid opening the same thing twice (root + path, diff, ...). */
	key?: string;
	/** Unsaved edits. */
	dirty?: boolean;
	el: HTMLElement;
	onShow?(): void;
	/** The tab stopped being visible (another tab or workspace is in front). */
	onHide?(): void;
	/** Open the tab's find UI. */
	find?(): void;
	save?(): Promise<void>;
	/** Scroll to a 1-based line, optionally selecting a range on it. */
	goToLine?(line: number, column?: number, length?: number): void;
	/**
	 * Tab-specific zoom (PDF pages, images). Views without it follow the
	 * window-wide text size instead. direction: 1 in, -1 out, 0 reset.
	 */
	zoom?(direction: 1 | -1 | 0): void;
	/** Clear the screen (terminals). */
	clear?(): void;
	/** The settings were edited: pick up what can change while running. */
	configChanged?(): void;
	/** What to remember about this tab for the next launch (null = do not restore). */
	state?(): TabState | null;
	focus?(): void;
	dispose?(): void;
	/** Re-read the file from disk (file tabs only). */
	reload?(): Promise<void>;
	/** Last seen modification time, used by auto-reload. */
	mtimeMs?: number;
}

interface Tab {
	view: TabView;
	attention: boolean;
}

interface Pane {
	type: "pane";
	parent: Split | null;
	el: HTMLElement;
	tabsEl: HTMLElement;
	bodyEl: HTMLElement;
	emptyEl: HTMLElement;
	tabs: Tab[];
	active: Tab | null;
}

interface Split {
	type: "split";
	parent: Split | null;
	/** "row" = children side by side, "column" = stacked. */
	direction: "row" | "column";
	a: LayoutNode;
	b: LayoutNode;
	/** Share of the space given to `a` (0..1). */
	ratio: number;
	el: HTMLElement;
}

type LayoutNode = Pane | Split;

export type Direction = "left" | "right" | "up" | "down";

export interface PaneGitInfo {
	branch: string | null;
	files: number;
	insertions: number;
	deletions: number;
}

export interface LayoutHooks {
	/** Create a terminal tab (the layout opens it in the focused pane). */
	createTerminal(): TabView;
	/** The focused pane or its active tab changed. */
	onChange(): void;
}

const MIN_PANE = 90;

export class PaneLayout {
	readonly el = h("div.layout");
	private root: LayoutNode;
	private focused: Pane;
	private closeWarned: TabView | null = null;
	private gitInfo: PaneGitInfo | null = null;

	constructor(private hooks: LayoutHooks) {
/** CSS round() (Safari 15.4+, Chromium 125+). */
const WHOLE_PIXELS = typeof CSS !== "undefined" && CSS.supports("width", "round(1.5px, 1px)");
		this.focused = this.createPane();
		this.root = this.focused;
		this.render();
	}

	get activeView(): TabView | null {
		return this.focused.active?.view ?? null;
	}

	get hasAttention(): boolean {
		return this.panes().some((pane) => pane.tabs.some((tab) => tab.attention));
	}

	get paneCount(): number {
		return this.panes().length;
	}

	get tabCount(): number {
		return this.panes().reduce((sum, pane) => sum + pane.tabs.length, 0);
	}

	/** Active tab of every pane (the ones currently on screen). */
	visibleViews(): TabView[] {
		return this.panes().flatMap((pane) => (pane.active ? [pane.active.view] : []));
	}

	/** Called when this workspace becomes the visible one. */
	show() {
		for (const pane of this.panes()) pane.active?.view.onShow?.();
		this.focused.active?.view.focus?.();
	}

	/** Called when another workspace takes over the screen. */
	hide() {
		for (const pane of this.panes()) pane.active?.view.onHide?.();
	}

	views(): TabView[] {
		return this.panes().flatMap((pane) => pane.tabs.map((tab) => tab.view));
	}

	/** Unread-attention views, in pane order. */
	attentionViews(): TabView[] {
		return this.panes().flatMap((pane) => pane.tabs.filter((tab) => tab.attention).map((tab) => tab.view));
	}

	/** Bring a specific tab to the front and focus its pane. */
	revealView(view: TabView): boolean {
		const pane = this.paneOf(view);
		const tab = pane?.tabs.find((candidate) => candidate.view === view);
		if (!pane || !tab) return false;
		this.focus(pane);
		this.activate(pane, tab);
		return true;
	}

	/** Redraw a tab after its title or dirty state changed. */
	refresh(view: TabView) {
		const pane = this.paneOf(view);
		if (pane) this.renderTabs(pane);
		this.hooks.onChange();
	}

	/** Open a view in a new pane to the right of the focused one. */
	openBeside(view: TabView) {
		this.splitWith("row", () => this.open(view));
	}

	/**
	 * Open a viewer without covering the terminal you are working in: if a
	 * terminal is in front, use a pane that already shows a file, or split once.
	 */
	openAlongsideTerminal(view: TabView) {
		if (this.focused.active?.view.kind !== "terminal") {
			this.open(view);
			return;
		}
		const viewerPane = this.panes().find(
			(pane) => pane !== this.focused && pane.active !== null && pane.active.view.kind !== "terminal",
		);
		if (viewerPane) {
			this.focus(viewerPane);
			this.open(view);
		} else {
			this.openBeside(view);
		}
	}

	/** Move a tab into a new pane beside its current one. */
	moveToSplit(view: TabView, direction: "row" | "column") {
		const pane = this.paneOf(view);
		const tab = pane?.tabs.find((candidate) => candidate.view === view);
		if (!pane || !tab || pane.tabs.length < 2) return; // already alone in its pane
		this.detach(pane, tab);
		this.focused = pane;
		this.splitWith(direction, () => this.open(view));
	}

	/** Move a tab into the pane that holds `anchor`, placing it before `anchor` (or last if null). */
	moveNextTo(view: TabView, anchor: TabView | null, targetPaneView: TabView = anchor ?? view) {
		const source = this.paneOf(view);
		const target = this.paneOf(targetPaneView);
		const tab = source?.tabs.find((candidate) => candidate.view === view);
		if (!source || !target || !tab || view === anchor) return;
		this.detach(source, tab, source !== target);
		const at = anchor ? target.tabs.findIndex((candidate) => candidate.view === anchor) : -1;
		target.tabs.splice(at < 0 ? target.tabs.length : at, 0, tab);
		target.bodyEl.append(view.el);
		if (this.paneOf(view)) this.focus(target);
		this.activate(target, tab);
	}

	/** Take a tab out of its pane without disposing the view. */
	private detach(pane: Pane, tab: Tab, collapseIfEmpty = true) {
		const index = pane.tabs.indexOf(tab);
		pane.tabs.splice(index, 1);
		tab.view.el.remove();
		if (pane.active === tab) {
			pane.active = null;
			const next = pane.tabs[Math.min(index, pane.tabs.length - 1)];
			if (next) this.activate(pane, next);
		}
		if (pane.tabs.length === 0 && collapseIfEmpty) this.closePane(pane);
		else this.renderTabs(pane);
	}

	private tabMenu(event: MouseEvent, pane: Pane, tab: Tab) {
		const { view } = tab;
		const items: (MenuItem | "-")[] = [
			{ label: "閉じる", run: () => this.close(pane, tab) },
			{
				label: "ほかのタブを閉じる",
				run: () => {
					for (const other of [...pane.tabs]) if (other !== tab) this.close(pane, other);
				},
			},
		];
		if (pane.tabs.length > 1) {
			items.push(
				"-",
				{ label: "右に分割して移動", run: () => this.moveToSplit(view, "row") },
				{ label: "下に分割して移動", run: () => this.moveToSplit(view, "column") },
			);
		}
		if (view.path) items.push("-", { label: "相対パスをコピー", run: () => void copyText(view.path!) });
		contextMenu(event, items);
	}

	/** Close a specific tab without asking (used when a shell exits). */
	closeView(view: TabView) {
		const pane = this.paneOf(view);
		const tab = pane?.tabs.find((candidate) => candidate.view === view);
		if (!pane || !tab) return;
		view.dirty = false;
		this.close(pane, tab);
	}

	/** Put the keyboard in a terminal: the one in front if any, else the nearest, else a new one. */
	focusTerminal() {
		if (this.focused.active?.view.kind === "terminal") {
			this.focused.active.view.focus?.();
			return;
		}
		const inFront = this.panes().find((pane) => pane.active?.view.kind === "terminal");
		const any = inFront?.active?.view ?? this.views().find((view) => view.kind === "terminal");
		if (any) this.revealView(any);
		else this.newTerminal();
	}

	/** Snapshot of the split tree and its tabs. */
	/** Branch and size of the uncommitted change, shown at the right of every pane's tab strip. */
	setGitInfo(info: PaneGitInfo | null) {
		if (JSON.stringify(info) === JSON.stringify(this.gitInfo)) return;
		this.gitInfo = info;
		for (const el of this.el.querySelectorAll<HTMLElement>(".pane-git")) this.drawGitInfo(el);
	}

	private drawGitInfo(el: HTMLElement) {
		const info = this.gitInfo;
		el.hidden = !info?.branch;
		if (!info?.branch) return;
		el.title = `${info.branch}: ${info.files} 個のファイルに変更（+${info.insertions} −${info.deletions}）`;
		el.replaceChildren(
			h("span.pane-git-icon", { html: icons.branch }),
			h("span.pane-git-branch", null, info.branch),
			...(info.insertions > 0 ? [h("span.pane-git-add", null, `+${info.insertions}`)] : []),
			...(info.deletions > 0 ? [h("span.pane-git-del", null, `−${info.deletions}`)] : []),
			// Untracked or binary files change no counted line: still say something changed.
			...(info.files > 0 && info.insertions === 0 && info.deletions === 0 ? [h("span.pane-git-add", null, `${info.files}*`)] : []),
		);
	}

	serialize(keep: (view: TabView) => boolean = () => true): LayoutState {
		const walk = (node: LayoutNode): LayoutState => {
			if (node.type === "split") {
				return { type: "split", direction: node.direction, ratio: node.ratio, a: walk(node.a), b: walk(node.b) };
			}
			const kept = node.tabs.flatMap((tab) => {
				const state = keep(tab.view) ? tab.view.state?.() : null;
				return state ? [{ state, active: tab === node.active }] : [];
			});
			return {
				type: "pane",
				tabs: kept.map((entry) => entry.state),
				active: Math.max(0, kept.findIndex((entry) => entry.active)),
				focused: node === this.focused,
			};
		};
		return walk(this.root);
	}

	/**
	 * Replace the (empty) layout with a saved one. `make` turns a remembered
	 * tab back into a view, or returns null if it can no longer be opened.
	 */
	restore(state: LayoutState, make: (tab: TabState) => TabView | null) {
		const fronts: [Pane, Tab][] = [];
		let focused: Pane | null = null;
		const build = (node: LayoutState, parent: Split | null): LayoutNode | null => {
			if (node.type === "pane") {
				const pane = this.createPane();
				pane.parent = parent;
				for (const saved of node.tabs) {
					const view = make(saved);
					if (!view) continue;
					view.el.classList.add("tab-view");
					view.el.hidden = true;
					pane.bodyEl.append(view.el);
					pane.tabs.push({ view, attention: false });
				}
				if (pane.tabs.length === 0) return null; // nothing could be restored here
				fronts.push([pane, pane.tabs[Math.min(node.active, pane.tabs.length - 1)]!]);
				if (node.focused) focused = pane;
				return pane;
			}
			const split: Split = {
				type: "split",
				parent,
				direction: node.direction,
				ratio: Math.min(0.9, Math.max(0.1, node.ratio)),
				a: null as unknown as LayoutNode,
				b: null as unknown as LayoutNode,
				el: h(`div.split.${node.direction}`),
			};
			const a = build(node.a, split);
			const b = build(node.b, split);
			if (!a || !b) {
				// One side came back empty: the other takes the whole space.
				const survivor = a ?? b;
				if (survivor) survivor.parent = parent;
				return survivor;
			}
			split.a = a;
			split.b = b;
			return split;
		};
		const root = build(state, null);
		if (!root) return false;
		this.root = root;
		this.focused = focused ?? this.panes()[0]!;
		this.render();
		for (const [pane, tab] of fronts) this.activate(pane, tab);
		this.focused.active?.view.focus?.();
		return true;
	}

	newTerminal() {
		this.open(this.hooks.createTerminal());
	}

	/** Split the focused pane; the new pane starts with a fresh terminal. */
	split(direction: "row" | "column") {
		this.splitWith(direction, () => this.newTerminal());
	}

	private splitWith(direction: "row" | "column", fill: () => void) {
		const target = this.focused;
		const rect = target.el.getBoundingClientRect();
		const size = direction === "row" ? rect.width : rect.height;
		if (size > 0 && size < MIN_PANE * 2) {
			fill(); // too small to halve: use the existing pane
			return;
		}

		const pane = this.createPane();
		const split: Split = {
			type: "split",
			parent: target.parent,
			direction,
			a: target,
			b: pane,
			ratio: 0.5,
			el: h(`div.split.${direction}`),
		};
		this.replace(target, split);
		target.parent = split;
		pane.parent = split;
		this.focused = pane;
		this.render();
		fill();
	}

	open(view: TabView) {
		const pane = this.focused;
		const tab: Tab = { view, attention: false };
		const at = pane.active ? pane.tabs.indexOf(pane.active) + 1 : pane.tabs.length;
		pane.tabs.splice(at, 0, tab);
		view.el.classList.add("tab-view");
		view.el.hidden = true;
		pane.bodyEl.append(view.el);
		this.activate(pane, tab);
	}

	/** The open tab with this identity, if any. */
	findByKey(key: string): TabView | null {
		return this.views().find((view) => view.key === key) ?? null;
	}

	/** Close the active tab; an emptied pane collapses into its neighbour. */
	closeActive() {
		if (this.focused.active) this.close(this.focused, this.focused.active);
		else this.closePane(this.focused);
	}

	cycleTab(delta: number) {
		const pane = this.focused;
		if (!pane.active || pane.tabs.length < 2) return;
		const next = (pane.tabs.indexOf(pane.active) + delta + pane.tabs.length) % pane.tabs.length;
		this.activate(pane, pane.tabs[next]!);
	}

	selectTab(index: number) {
		const tab = this.focused.tabs[Math.min(index, this.focused.tabs.length - 1)];
		if (tab) this.activate(this.focused, tab);
	}

	/** Move focus to the nearest pane in the given direction. */
	focusDirection(direction: Direction) {
		const from = this.focused.el.getBoundingClientRect();
		const horizontal = direction === "left" || direction === "right";
		let best: Pane | null = null;
		let bestScore = Number.POSITIVE_INFINITY;
		for (const pane of this.panes()) {
			if (pane === this.focused) continue;
			const rect = pane.el.getBoundingClientRect();
			const gap =
				direction === "left"
					? from.left - rect.right
					: direction === "right"
						? rect.left - from.right
						: direction === "up"
							? from.top - rect.bottom
							: rect.top - from.bottom;
			if (gap < -1) continue; // not on that side
			// Prefer panes that overlap on the other axis, then the closest one.
			const overlap = horizontal
				? Math.min(from.bottom, rect.bottom) - Math.max(from.top, rect.top)
				: Math.min(from.right, rect.right) - Math.max(from.left, rect.left);
			const offset = horizontal ? Math.abs(rect.top - from.top) : Math.abs(rect.left - from.left);
			const score = gap * 4 + (overlap > 0 ? 0 : 10_000) + offset;
			if (score < bestScore) {
				bestScore = score;
				best = pane;
			}
		}
		if (best) {
			this.focus(best);
			best.active?.view.focus?.();
		}
	}

	setTitle(view: TabView, title: string) {
		if (view.title === title) return;
		view.title = title;
		this.refresh(view);
	}

	/** Flag a tab (terminal bell) until the user looks at it. */
	markAttention(view: TabView, visible: boolean) {
		const pane = this.paneOf(view);
		const tab = pane?.tabs.find((candidate) => candidate.view === view);
		if (!pane || !tab) return;
		if (visible && pane.active === tab && pane === this.focused && document.hasFocus()) return;
		tab.attention = true;
		this.renderTabs(pane);
		this.hooks.onChange();
	}

	dispose() {
		for (const pane of this.panes()) {
			for (const tab of pane.tabs) tab.view.dispose?.();
		}
		this.el.remove();
	}

	// ── internals ──────────────────────────────────────────

	private panes(node: LayoutNode = this.root): Pane[] {
		return node.type === "pane" ? [node] : [...this.panes(node.a), ...this.panes(node.b)];
	}

	private paneOf(view: TabView) {
		return this.panes().find((pane) => pane.tabs.some((tab) => tab.view === view));
	}

	private createPane(): Pane {
		const tabsEl = h("div.tabs", { role: "tablist" });
		const bodyEl = h("div.pane-body");
		const emptyEl = h(
			"div.pane-empty",
			null,
			h("p", null, "ファイルを開くか、ターミナルを起動します"),
			h("button.primary", { onClick: () => this.newTerminal() }, "新しいターミナル"),
		);
		bodyEl.append(emptyEl);
		const pane: Pane = {
			type: "pane",
			parent: null,
			el: h("section.pane"),
			tabsEl,
			bodyEl,
			emptyEl,
			tabs: [],
			active: null,
		};
		const act = (run: () => void) => () => {
			this.focus(pane);
			run();
		};
		const actions = h(
			"div.pane-actions",
			null,
			iconButton(icons.plus, "新しいターミナル", act(() => this.newTerminal())),
			iconButton(icons.splitRight, "右に分割", act(() => this.split("row"))),
			iconButton(icons.splitDown, "下に分割", act(() => this.split("column"))),
		);
		const info = h("div.pane-git");
		this.drawGitInfo(info);
		pane.el.append(h("header.pane-head", null, tabsEl, info, actions), bodyEl);
		// Dropping a tab on the empty part of a strip moves it to the end of that pane.
		tabsEl.addEventListener("dragover", (event) => {
			if (dragged?.layout === this) event.preventDefault();
		});
		tabsEl.addEventListener("drop", (event) => {
			if (dragged?.layout !== this || pane.tabs.length === 0) return;
			event.preventDefault();
			this.moveNextTo(dragged.view, null, pane.tabs[0]!.view);
		});
		pane.el.addEventListener("mousedown", () => this.focus(pane), true);
		pane.el.addEventListener("focusin", () => this.focus(pane));
		return pane;
	}

	private replace(old: LayoutNode, next: LayoutNode) {
		const parent = old.parent;
		next.parent = parent;
		if (!parent) this.root = next;
		else if (parent.a === old) parent.a = next;
		else parent.b = next;
	}

	private focus(pane: Pane) {
		if (this.focused === pane) return;
		this.focused = pane;
		// Looking at a pane acknowledges whatever its front tab was flagging.
		if (pane.active?.attention) {
			pane.active.attention = false;
			this.renderTabs(pane);
		}
		this.markFocus();
		this.hooks.onChange();
	}

	private markFocus() {
		for (const each of this.panes()) each.el.classList.toggle("focused", each === this.focused);
	}

	private activate(pane: Pane, tab: Tab) {
		const previous = pane.active;
		pane.active = tab;
		tab.attention = false;
		for (const each of pane.tabs) each.view.el.hidden = each !== tab;
		if (previous && previous !== tab) previous.view.onHide?.();
		pane.emptyEl.hidden = true;
		this.renderTabs(pane);
		tab.view.onShow?.();
		tab.view.focus?.();
		this.hooks.onChange();
	}

	private close(pane: Pane, tab: Tab) {
		const index = pane.tabs.indexOf(tab);
		if (index < 0) return;
		// Unsaved edits: the first close only warns, a second one within a few
		// seconds discards. (No modal: webview confirm() is not reliable everywhere.)
		if (tab.view.dirty && this.closeWarned !== tab.view) {
			this.closeWarned = tab.view;
			setTimeout(() => {
				if (this.closeWarned === tab.view) this.closeWarned = null;
			}, 4000);
			toast(`「${tab.view.title}」に未保存の変更があります。もう一度閉じると破棄します。`);
			return;
		}
		pane.tabs.splice(index, 1);
		tab.view.dispose?.();
		tab.view.el.remove();
		if (pane.active === tab) {
			pane.active = null;
			const next = pane.tabs[Math.min(index, pane.tabs.length - 1)];
			if (next) {
				this.activate(pane, next);
				return;
			}
			this.closePane(pane);
			return;
		}
		this.renderTabs(pane);
		this.hooks.onChange();
	}

	private closePane(pane: Pane) {
		for (const tab of pane.tabs) {
			tab.view.dispose?.();
			tab.view.el.remove();
		}
		pane.tabs = [];
		pane.active = null;
		const parent = pane.parent;
		if (!parent) {
			// Last pane of the workspace: keep it, showing the empty state.
			pane.emptyEl.hidden = false;
			this.renderTabs(pane);
			this.hooks.onChange();
			return;
		}
		const sibling = parent.a === pane ? parent.b : parent.a;
		this.replace(parent, sibling);
		if (this.focused === pane) this.focused = this.panes(sibling)[0]!;
		this.render();
		this.focused.active?.view.focus?.();
		this.hooks.onChange();
	}

	private renderTabs(pane: Pane) {
		pane.tabsEl.replaceChildren(
			...pane.tabs.map((tab) => {
				const el = h(
					"div.tab",
					{ role: "tab", title: tab.view.path ?? tab.view.title, draggable: "true" },
					h("span.tab-icon", { html: tab.view.icon }),
					h("span.tab-title", null, tab.view.title),
					tab.attention ? h("span.tab-dot") : null,
					tab.view.dirty ? h("span.tab-dirty", { title: "未保存" }) : null,
					h("button.tab-close", {
						title: "閉じる",
						html: icons.close,
						onMousedown: (event: MouseEvent) => event.stopPropagation(),
						onClick: (event: MouseEvent) => {
							event.stopPropagation();
							this.close(pane, tab);
						},
					}),
				);
				if (tab === pane.active) el.classList.add("active");
				// Activation is on click, not mousedown: redrawing the strip on
				// mousedown would replace the element and cancel a drag before it starts.
				el.addEventListener("click", () => this.activate(pane, tab));
				el.addEventListener("auxclick", (event) => {
					if (event.button === 1) this.close(pane, tab);
				});
				el.addEventListener("contextmenu", (event) => this.tabMenu(event, pane, tab));
				el.addEventListener("dragstart", (event) => {
					dragged = { layout: this, view: tab.view };
					event.dataTransfer?.setData("application/x-green-tab", tab.view.title);
					if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
				});
				el.addEventListener("dragend", () => {
					dragged = null;
				});
				// Dropping on a tab inserts before it.
				el.addEventListener("dragover", (event) => {
					if (dragged?.layout !== this) return;
					event.preventDefault();
					el.classList.add("drop-before");
				});
				el.addEventListener("dragleave", () => el.classList.remove("drop-before"));
				el.addEventListener("drop", (event) => {
					el.classList.remove("drop-before");
					if (dragged?.layout !== this) return;
					event.preventDefault();
					event.stopPropagation();
					this.moveNextTo(dragged.view, tab.view);
				});
				return el;
			}),
		);
		pane.tabsEl.querySelector(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
		// cmux-style ring around a pane that is waiting for attention.
		pane.el.classList.toggle("attention", pane.tabs.some((tab) => tab.attention));
	}

	/** Rebuild the DOM tree from the layout tree (pane elements are reused). */
	private render() {
		const build = (node: LayoutNode): HTMLElement => {
			if (node.type === "pane") {
				node.el.style.flex = "";
				return node.el;
			}
			const a = build(node.a);
			const b = build(node.b);
			const apply = () => {
				if (WHOLE_PIXELS) {
					// The first side gets a whole number of pixels and the second the
					// rest. With two proportional sides the divider landed between
					// device pixels and was drawn blurred, twice as thick.
					a.style.flex = `0 0 round(calc((100% - 1px) * ${node.ratio}), 1px)`;
					b.style.flex = "1 1 0";
				} else {
					a.style.flex = `${node.ratio} 1 0`;
					b.style.flex = `${1 - node.ratio} 1 0`;
				}
			};
			apply();
			node.el.replaceChildren(a, this.resizer(node, apply), b);
			return node.el;
		};
		const top = build(this.root);
		top.style.flex = "1 1 0";
		this.el.replaceChildren(top);
		this.markFocus();
		for (const pane of this.panes()) pane.active?.view.onShow?.();
	}

	private resizer(split: Split, apply: () => void): HTMLElement {
		const row = split.direction === "row";
		const handle = h(`div.resizer.${row ? "vertical" : "horizontal"}`);
		dragHandle(handle, row ? "x" : "y", () => {
			const rect = split.el.getBoundingClientRect();
			const total = row ? rect.width : rect.height;
			const start = split.ratio * total;
			const min = Math.min(MIN_PANE, total / 2);
			return (delta) => {
				split.ratio = Math.min(total - min, Math.max(min, start + delta)) / total;
				apply();
			};
		});
		return handle;
	}
}
