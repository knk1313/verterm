// One workspace's pane layout: a binary tree of splits whose leaves are panes,
// each pane holding a strip of tabs (terminals and file previews).

import { type LayoutState, sameJson, type TabState } from "../shared/config";
import { h, iconButton, textButton } from "./dom";
import { dragHandle, type DropSide, dropSide, sideBox, trackDrag } from "./drag";
import { icons } from "./icons";
import { restoreScroll, watchScroll } from "./scroll-keeper";
import { contextMenu, copyText, type MenuItem, menuUnder, toast } from "./overlay";

/** Where a dragged tab would land: in a strip, or on a pane (an edge splits it, the middle joins it). */
type DropTarget =
	| { kind: "strip"; pane: Pane; before: TabView | null; bar: DOMRect }
	| { kind: "body"; pane: Pane; side: DropSide };

export interface TabView {
	kind: "terminal" | "markdown" | "pdf" | "image" | "text" | "diff" | "browser";
	title: string;
	icon: string;
	/** Root-relative path for file tabs. */
	path?: string;
	/** Identity used to avoid opening the same thing twice (root + path, diff, ...). */
	key?: string;
	/** Root (folder) a file or diff tab was opened from; unset for terminals and browsers. */
	rootId?: string;
	/** Unsaved edits. */
	dirty?: boolean;
	/**
	 * Why closing this tab would lose something other than unsaved edits (a
	 * command still running in a terminal), or null if it can simply close.
	 */
	closeWarning?(): string | null;
	el: HTMLElement;
	onShow?(): void;
	/**
	 * The tab was on screen and still is, but the panes were rearranged around
	 * it (a split, a pane closed). Without it, onShow is called instead.
	 */
	onRelayout?(): void;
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
	/** Switch between the terminal and the agent's conversation (terminals). */
	toggleConversation?(): void;
	/** The settings were edited: pick up what can change while running. */
	configChanged?(): void;
	/** Whether this view is the active tab of the focused pane. */
	setFocused?(focused: boolean): void;
	/** What to remember about this tab for the next launch (null = do not restore). */
	state?(): TabState | null;
	focus?(): void;
	dispose?(): void;
	/**
	 * Leave the file alone when it changes on disk for now: something is still
	 * writing it (a TeX build making this PDF), and will reload the tab itself.
	 */
	holdReload?: boolean;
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
	tabsObserver: ResizeObserver;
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
	/** Create an empty browser tab. */
	createBrowser(): TabView;
	/** The focused pane or its active tab changed. */
	onChange(): void;
	/** A tab was closed for good (not moved): forget what refers to it. */
	onViewClosed(view: TabView): void;
}

const MIN_PANE = 90;
/** The narrowest pane worth opening something beside by itself (a page, a diff): below twice this it becomes a tab. */
const MIN_BESIDE = 160;
/** CSS round() (Safari 15.4+, Chromium 125+). */
const WHOLE_PIXELS = typeof CSS !== "undefined" && CSS.supports("width", "round(1.5px, 1px)");

export class PaneLayout {
	readonly el = h("div.layout");
	private root: LayoutNode;
	private focused: Pane;
	/** Tabs whose close was refused with a warning a moment ago: closing them again goes through. */
	private closeWarned = new Set<TabView>();
	private gitInfo: PaneGitInfo | null = null;
	/** Views moved in the page while not on screen: their place is put back when they are shown. */
	private moved = new WeakSet<TabView>();
	/** Each tab's element in its strip, kept while the tab is open (see renderTabs). */
	private tabEls = new WeakMap<Tab, { el: HTMLElement; update(active: boolean): void }>();

	constructor(private hooks: LayoutHooks) {
		watchScroll(this.el);
		this.focused = this.createPane();
		this.root = this.focused;
		this.render();
	}

	/**
	 * This workspace is the one on screen (Workspaces hides the others' layouts).
	 * Tabs are told they are shown only then: a browser tab puts its native page
	 * over the window when told, and one in a workspace in the background (a tab
	 * switched or a pane split there, by a restore or a command) covered the
	 * workspace the user was looking at.
	 */
	private get onScreen(): boolean {
		return !this.el.hidden;
	}

	get activeView(): TabView | null {
		return this.focused.active?.view ?? null;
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
		for (const pane of this.panes()) if (pane.active) this.reveal(pane.active.view);
		this.syncFocus();
		this.focused.active?.view.focus?.();
	}

	/** Called when another workspace takes over the screen. */
	hide() {
		for (const pane of this.panes()) pane.active?.view.onHide?.();
		for (const pane of this.panes()) for (const tab of pane.tabs) tab.view.setFocused?.(false);
	}

	/** The view is on screen now. */
	private reveal(view: TabView) {
		if (this.moved.delete(view)) restoreScroll(view.el);
		view.onShow?.();
	}

	views(): TabView[] {
		return this.panes().flatMap((pane) => pane.tabs.map((tab) => tab.view));
	}

	/** The focused pane's tabs, in the order of its tab strip (for tests: what the number keys count). */
	focusedViews(): TabView[] {
		return this.focused.tabs.map((tab) => tab.view);
	}

	/** Unread-attention views, in pane order. */
	attentionViews(): TabView[] {
		return this.panes().flatMap((pane) => pane.tabs.filter((tab) => tab.attention).map((tab) => tab.view));
	}

	/** Bring a specific tab to the front and focus its pane. */
	revealView(view: TabView): boolean {
		const found = this.locate(view);
		if (!found) return false;
		const { pane, tab } = found;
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
		this.splitWith("row", () => this.open(view), MIN_BESIDE);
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

	/**
	 * Open a viewer next to `anchor` without covering it or taking the focus:
	 * in the largest other pane that shows a file (not a terminal), else in a
	 * new pane to the right of `anchor`'s. The pane that had the focus keeps it.
	 */
	openBesideOf(view: TabView, anchor: TabView) {
		const home = this.paneOf(anchor);
		if (!home) {
			this.open(view);
			return;
		}
		const before = this.focused;
		const area = (pane: Pane) => pane.el.offsetWidth * pane.el.offsetHeight;
		const other = this.panes()
			.filter((pane) => pane !== home && pane.active !== null && pane.active.view.kind !== "terminal")
			.sort((a, b) => area(b) - area(a))[0];
		this.focused = other ?? home;
		if (other) this.open(view);
		else this.splitWith("row", () => this.open(view), MIN_BESIDE);
		// Too small to split: it went into `anchor`'s own pane. Keep `anchor` in front.
		const homeTab = home.tabs.find((tab) => tab.view === anchor);
		if (homeTab && home.active !== homeTab) this.activate(home, homeTab);
		this.focus(this.panes().includes(before) ? before : home);
		this.markFocus();
		this.focused.active?.view.focus?.();
	}

	/** Move a tab into a new pane beside its current one. */
	moveToSplit(view: TabView, direction: "row" | "column") {
		const found = this.locate(view);
		if (!found || found.pane.tabs.length < 2) return; // already alone in its pane
		const { pane, tab } = found;
		this.detach(pane, tab);
		this.focused = pane;
		this.splitWith(direction, () => this.open(view));
	}

	/** Move a tab into the pane that holds `anchor`, placing it before `anchor` (or last if null). */
	moveNextTo(view: TabView, anchor: TabView | null, targetPaneView: TabView = anchor ?? view) {
		const target = this.paneOf(targetPaneView);
		if (target) this.moveInto(view, target, anchor);
	}

	private moveInto(view: TabView, target: Pane, anchor: TabView | null) {
		const found = this.locate(view);
		if (!found || view === anchor) return;
		const { pane: source, tab } = found;
		this.detach(source, tab, source !== target);
		const at = anchor ? target.tabs.findIndex((candidate) => candidate.view === anchor) : -1;
		target.tabs.splice(at < 0 ? target.tabs.length : at, 0, tab);
		target.bodyEl.append(view.el);
		this.moved.add(view);
		if (this.paneOf(view)) this.focus(target);
		this.activate(target, tab);
	}

	/** Move a tab into a new pane on one side of `target` (dropping a tab on a pane's edge). */
	private moveToEdge(view: TabView, target: Pane, side: "left" | "right" | "top" | "bottom") {
		const found = this.locate(view);
		if (!found) return;
		const { pane: source, tab } = found;
		if (source === target && source.tabs.length < 2) return; // it already has that pane to itself
		this.detach(source, tab, source !== target);
		this.focused = target;
		this.splitWith(side === "left" || side === "right" ? "row" : "column", () => this.open(view));
		// A split puts the new pane second (right / below): swap for left and top.
		const pane = this.paneOf(view);
		const split = pane?.parent;
		if ((side === "left" || side === "top") && pane && split && split.b === pane && pane !== target) {
			[split.a, split.b] = [split.b, split.a];
			split.ratio = 1 - split.ratio;
			this.render();
		}
	}

	/** What a tab dropped at this point would do, or null for "nothing". */
	private dropTargetAt(x: number, y: number, view: TabView): DropTarget | null {
		const hit = document.elementFromPoint(x, y);
		const pane = hit ? this.panes().find((candidate) => candidate.el.contains(hit)) : undefined;
		if (!hit || !pane) return null;
		if (hit.closest(".pane-head")) {
			const strip = pane.tabsEl.getBoundingClientRect();
			const tabEl = hit.closest(".tab");
			const index = tabEl ? [...pane.tabsEl.children].indexOf(tabEl) : -1;
			if (tabEl && index >= 0) {
				const rect = tabEl.getBoundingClientRect();
				const after = x > rect.left + rect.width / 2;
				const before = pane.tabs[index + (after ? 1 : 0)]?.view ?? null;
				return { kind: "strip", pane, before, bar: new DOMRect(after ? rect.right - 1 : rect.left - 1, strip.top, 2, strip.height) };
			}
			const last = pane.tabsEl.lastElementChild?.getBoundingClientRect();
			return { kind: "strip", pane, before: null, bar: new DOMRect((last?.right ?? strip.left) - 1, strip.top, 2, strip.height) };
		}
		const rect = pane.bodyEl.getBoundingClientRect();
		if (rect.width === 0 || rect.height === 0) return null;
		const side = dropSide(rect, x, y);
		const own = this.paneOf(view) === pane;
		// Onto its own pane: the middle changes nothing, and a lone tab has nothing to split from.
		if (own && (side === "center" || pane.tabs.length < 2)) return null;
		return { kind: "body", pane, side };
	}

	/**
	 * Drag a tab with the pointer, as in cmux: along a strip to reorder, onto
	 * another strip or the middle of a pane to move it there, onto a pane's edge
	 * to split that pane.
	 */
	private trackTabDrag(down: MouseEvent, view: TabView) {
		trackDrag<DropTarget>(down, {
			label: () => view,
			targetAt: (x, y) => this.dropTargetAt(x, y, view),
			marker: (target) =>
				target.kind === "strip" ? { box: target.bar, bar: true } : { box: sideBox(target.pane.bodyEl.getBoundingClientRect(), target.side), bar: false },
			drop: (target) => {
				if (target.kind === "strip") this.moveInto(view, target.pane, target.before);
				else if (target.side === "center") this.moveInto(view, target.pane, null);
				else this.moveToEdge(view, target.pane, target.side);
			},
		});
	}

	/** Take a tab out of its pane without disposing the view. */
	private detach(pane: Pane, tab: Tab, collapseIfEmpty = true) {
		const index = pane.tabs.indexOf(tab);
		pane.tabs.splice(index, 1);
		tab.view.el.remove();
		this.moved.add(tab.view);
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
			{ label: "閉じる", icon: icons.close, run: () => this.close(pane, tab) },
			{ label: "ほかのタブを閉じる", run: () => this.closeOthers(view) },
		];
		if (pane.tabs.length > 1) {
			items.push(
				"-",
				{ label: "右に分割して移動", icon: icons.splitRight, run: () => this.moveToSplit(view, "row") },
				{ label: "下に分割して移動", icon: icons.splitDown, run: () => this.moveToSplit(view, "column") },
			);
		}
		if (view.path) items.push("-", { label: "相対パスをコピー", icon: icons.copy, run: () => void copyText(view.path!) });
		contextMenu(event, items);
	}

	/** Close a specific tab without asking (used when a shell exits). */
	closeView(view: TabView) {
		const found = this.locate(view);
		if (found) this.close(found.pane, found.tab, "force");
	}

	/**
	 * Close every other tab of `view`'s pane. Tabs that would lose something
	 * (unsaved edits, a running command) stay open after one warning for all
	 * of them; running it again within a few seconds closes those too.
	 */
	closeOthers(view: TabView) {
		const found = this.locate(view);
		if (!found) return;
		let held = 0;
		for (const other of [...found.pane.tabs]) {
			if (other !== found.tab && !this.close(found.pane, other, "quiet")) held++;
		}
		if (held > 0) toast(`未保存の変更か実行中のコマンドがあるタブが ${held} 件あります。もう一度実行すると閉じます。`);
	}

	/** Why closing each tab would lose something (unsaved edits, running commands), one line per tab. */
	closeWarnings(): string[] {
		return this.views().flatMap((view) => this.warningFor(view) ?? []);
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

	/** Branch and size of the uncommitted change, shown at the right of every pane's tab strip. */
	setGitInfo(info: PaneGitInfo | null) {
		if (sameJson(info, this.gitInfo)) return;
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

	/** Snapshot of the split tree and its tabs. */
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

	/**
	 * Split the pane holding `view` (the `verterm split` command): the new pane starts with a
	 * fresh terminal, returned. null if `view` is not in this layout.
	 */
	splitBeside(view: TabView, direction: "row" | "column"): TabView | null {
		const pane = this.paneOf(view);
		if (!pane) return null;
		const before = this.focused;
		const keyboard = document.activeElement;
		this.focused = pane;
		this.split(direction);
		const added = this.activeView;
		// Asked for from another pane, or while the person types outside the panes: they go on where they are.
		if (before !== pane || (keyboard && keyboard !== document.body && !this.el.contains(keyboard))) {
			this.focused = before;
			this.markFocus();
			if (keyboard instanceof HTMLElement && keyboard !== document.body && keyboard.isConnected) keyboard.focus({ preventScroll: true });
			else if (before.active) this.takeKeyboard(before.active.view);
		}
		return added;
	}

	private splitWith(direction: "row" | "column", fill: () => void, min = MIN_PANE) {
		const target = this.focused;
		const rect = target.el.getBoundingClientRect();
		const size = direction === "row" ? rect.width : rect.height;
		if (size > 0 && size < min * 2) {
			fill(); // too small to halve: use the existing pane
			return;
		}

		const pane = this.createPane();
		// A split immediately fills the new pane: keep the empty-pane placeholder hidden so it never flashes.
		pane.emptyEl.hidden = true;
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

	/**
	 * Put `next` where `old` is (same pane and place; in front if it was) and
	 * close `old` for good. False if `old` is not open here.
	 */
	replaceView(old: TabView, next: TabView): boolean {
		const found = this.locate(old);
		if (!found) return false;
		const { pane, tab } = found;
		const fresh: Tab = { view: next, attention: false };
		pane.tabs.splice(pane.tabs.indexOf(tab), 1, fresh);
		next.el.classList.add("tab-view");
		next.el.hidden = true;
		pane.bodyEl.append(next.el);
		const front = pane.active === tab;
		// The keyboard stays where it is (the tree, another pane), unless it was in the old tab.
		const hadKeyboard = old.el.contains(document.activeElement);
		if (front) pane.active = null;
		this.discard(old);
		if (front) this.activate(pane, fresh, hadKeyboard);
		else {
			this.renderTabs(pane);
			this.hooks.onChange();
		}
		return true;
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
			if (best.active) this.takeKeyboard(best.active.view);
		}
	}

	setTitle(view: TabView, title: string) {
		if (view.title === title) return;
		view.title = title;
		this.refresh(view);
	}

	/** Flag a tab (terminal bell) until the user looks at it. */
	markAttention(view: TabView, visible: boolean) {
		const found = this.locate(view);
		if (!found) return;
		const { pane, tab } = found;
		if (visible && pane.active === tab && pane === this.focused && document.hasFocus()) return;
		tab.attention = true;
		this.renderTabs(pane);
		this.hooks.onChange();
	}

	dispose() {
		for (const pane of this.panes()) {
			pane.tabsObserver.disconnect();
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

	/** The pane and tab holding `view`, if it is open in this layout. */
	private locate(view: TabView): { pane: Pane; tab: Tab } | null {
		for (const pane of this.panes()) {
			const tab = pane.tabs.find((candidate) => candidate.view === view);
			if (tab) return { pane, tab };
		}
		return null;
	}

	/** What closing this tab would lose, or null. */
	private warningFor(view: TabView): string | null {
		if (view.dirty) return `「${view.title}」に未保存の変更があります。もう一度閉じると破棄します。`;
		return view.closeWarning?.() ?? null;
	}

	private createPane(): Pane {
		const tabsEl = h("div.tabs", { role: "tablist" });
		const bodyEl = h("div.pane-body");
		const emptyEl = h(
			"div.pane-empty",
			null,
			h("p", null, "ファイルを開くか、ターミナルを起動します"),
			textButton("新しいターミナル", () => this.newTerminal(), { primary: true }),
		);
		bodyEl.append(emptyEl);
		const tabsObserver = new ResizeObserver(() => this.markOverflow(pane));
		const pane: Pane = {
			type: "pane",
			parent: null,
			el: h("section.pane"),
			tabsEl,
			bodyEl,
			emptyEl,
			tabsObserver,
			tabs: [],
			active: null,
		};
		const act = (run: () => void) => () => {
			this.focus(pane);
			run();
		};
		const more: MenuItem[] = [
			{ label: "新しいブラウザーのタブ", icon: icons.globe, run: act(() => this.open(this.hooks.createBrowser())) },
			{ label: "右に分割", icon: icons.splitRight, run: act(() => this.split("row")) },
			{ label: "下に分割", icon: icons.splitDown, run: act(() => this.split("column")) },
		];
		const actions = h(
			"div.pane-actions",
			null,
			iconButton(icons.plus, "新しいターミナル", act(() => this.newTerminal())),
			...more.map(({ label, icon, run }) => iconButton(icon!, label, run, { className: "pane-wide" })),
			// In a narrow pane (index.css) the three above are in this menu, and the tabs get their room.
			iconButton(icons.more, "ほかの操作", (event) => menuUnder(event.currentTarget as HTMLElement, more), { className: "pane-more" }),
		);
		const info = h("div.pane-git");
		this.drawGitInfo(info);
		pane.el.append(h("header.pane-head", null, tabsEl, info, actions), bodyEl);
		// A strip with more tabs than fit scrolls; its cut-off ends fade out.
		tabsEl.addEventListener("scroll", () => this.markOverflow(pane), { passive: true });
		tabsObserver.observe(tabsEl);
		// A vertical wheel moves along the strip too.
		tabsEl.addEventListener(
			"wheel",
			(event) => {
				if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) tabsEl.scrollLeft += event.deltaY;
			},
			{ passive: true },
		);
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
		if (pane.active?.view.kind === "terminal") pane.active.view.focus?.();
		this.hooks.onChange();
	}

	private markFocus() {
		for (const each of this.panes()) each.el.classList.toggle("focused", each === this.focused);
		this.syncFocus();
	}

	private syncFocus() {
		for (const pane of this.panes()) {
			for (const tab of pane.tabs) tab.view.setFocused?.(pane === this.focused && tab === pane.active);
		}
	}

	/** Give a view the keyboard; one with no field of its own (preview, diff, PDF) gets it on its scroll box, so that a terminal beside it does not keep it. */
	takeKeyboard(view: TabView) {
		view.focus?.();
		const at = document.activeElement;
		if (view.el.contains(at) || (at !== document.body && !at?.closest(".pane"))) return;
		const box = view.el.querySelector<HTMLElement>(".viewer-scroll");
		if (!box) return;
		box.tabIndex = -1;
		box.focus({ preventScroll: true });
	}

	private activate(pane: Pane, tab: Tab, takeFocus = true) {
		const previous = pane.active;
		pane.active = tab;
		tab.attention = false;
		for (const each of pane.tabs) each.view.el.hidden = each !== tab;
		if (previous && previous !== tab) previous.view.onHide?.();
		pane.emptyEl.hidden = true;
		this.renderTabs(pane);
		this.syncFocus();
		if (this.onScreen) this.reveal(tab.view);
		if (takeFocus) this.takeKeyboard(tab.view);
		this.hooks.onChange();
	}

	/**
	 * Close a tab. Unsaved edits or a running command: the first close only
	 * warns (a toast, unless "quiet"), a second one within a few seconds goes
	 * through. (No modal: webview confirm() is not reliable everywhere.)
	 * "force" skips the warning (the shell already exited). Returns whether the tab closed.
	 */
	private close(pane: Pane, tab: Tab, mode: "ask" | "quiet" | "force" = "ask"): boolean {
		const index = pane.tabs.indexOf(tab);
		if (index < 0) return false;
		const warning = mode === "force" ? null : this.warningFor(tab.view);
		if (warning && !this.closeWarned.has(tab.view)) {
			this.closeWarned.add(tab.view);
			setTimeout(() => this.closeWarned.delete(tab.view), 4000);
			if (mode === "ask") toast(warning);
			return false;
		}
		this.closeWarned.delete(tab.view);
		pane.tabs.splice(index, 1);
		this.discard(tab.view);
		if (pane.active === tab) {
			pane.active = null;
			const next = pane.tabs[Math.min(index, pane.tabs.length - 1)];
			// A tab that ended by itself ("force": its shell exited) in a pane without the keyboard
			// does not take it: the user is typing in another pane.
			if (next) this.activate(pane, next, mode !== "force" || pane === this.focused);
			else this.closePane(pane);
			return true;
		}
		this.renderTabs(pane);
		this.hooks.onChange();
		return true;
	}

	/** Dispose a tab that is gone for good. */
	private discard(view: TabView) {
		view.dispose?.();
		view.el.remove();
		this.hooks.onViewClosed(view);
	}

	private closePane(pane: Pane) {
		for (const tab of pane.tabs) this.discard(tab.view);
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
		pane.tabsObserver.disconnect();
		this.replace(parent, sibling);
		if (this.focused === pane) this.focused = this.panes(sibling)[0]!;
		this.render();
		this.focused.active?.view.focus?.();
		this.hooks.onChange();
	}

	/** Tell the stylesheet which ends of a tab strip are cut off. */
	private markOverflow(pane: Pane) {
		const strip = pane.tabsEl;
		strip.classList.toggle("more-left", strip.scrollLeft > 1);
		strip.classList.toggle("more-right", strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 1);
	}

	/**
	 * A tab's element in the strip. Made once: the strip is redrawn whenever any tab's title, dot or
	 * state changes, and one replaced between the press and the release of a click never got the click.
	 */
	private tabEl(tab: Tab) {
		const known = this.tabEls.get(tab);
		if (known) return known;
		const { view } = tab;
		const icon = h("span.tab-icon");
		const title = h("span.tab-title");
		const dot = h("span.tab-dot", { title: "通知あり", role: "img", "aria-label": "通知あり" });
		const dirty = h("span.tab-dirty", { title: "未保存" });
		/** The pane it is in now: a tab moves between panes. */
		const inPane = (run: (pane: Pane) => void) => {
			const pane = this.locate(view)?.pane;
			if (pane) run(pane);
		};
		const el = h(
			"div.tab",
			{ role: "tab" },
			icon,
			title,
			iconButton(
				icons.close,
				"閉じる",
				(event) => {
					event.stopPropagation();
					inPane((pane) => this.close(pane, tab));
				},
				{ className: "tab-close", attrs: { onMousedown: (event: MouseEvent) => event.stopPropagation() } },
			),
		);
		// Activation is on click, not mousedown, so that pressing a tab to drag it does not switch to it first.
		el.addEventListener("click", () => inPane((pane) => this.activate(pane, tab)));
		el.addEventListener("auxclick", (event) => {
			if (event.button === 1) inPane((pane) => this.close(pane, tab));
		});
		el.addEventListener("contextmenu", (event) => inPane((pane) => this.tabMenu(event, pane, tab)));
		el.addEventListener("mousedown", (event) => {
			if (event.button === 0) this.trackTabDrag(event, view);
		});
		let drawn = "";
		let iconDrawn = "";
		const update = (active: boolean) => {
			const tip = view.path ?? view.title;
			const now = JSON.stringify([active, tip, view.title, view.icon, tab.attention, !!view.dirty]);
			if (now === drawn) return;
			drawn = now;
			el.title = tip;
			el.setAttribute("aria-selected", String(active));
			el.classList.toggle("active", active);
			if (iconDrawn !== view.icon) {
				icon.innerHTML = view.icon;
				iconDrawn = view.icon;
			}
			title.textContent = view.title;
			dot.remove();
			dirty.remove();
			title.after(...(tab.attention ? [dot] : []), ...(view.dirty ? [dirty] : []));
		};
		const made = { el, update };
		this.tabEls.set(tab, made);
		return made;
	}

	private renderTabs(pane: Pane) {
		const els = pane.tabs.map((tab) => {
			const { el, update } = this.tabEl(tab);
			update(tab === pane.active);
			return el;
		});
		if (els.length !== pane.tabsEl.children.length || els.some((el, index) => pane.tabsEl.children[index] !== el)) pane.tabsEl.replaceChildren(...els);
		// Keep the active tab in view (scrolling only the strip, never an ancestor).
		const strip = pane.tabsEl;
		const current = strip.querySelector<HTMLElement>(".tab.active");
		if (current) {
			if (current.offsetLeft < strip.scrollLeft) strip.scrollLeft = current.offsetLeft;
			else if (current.offsetLeft + current.offsetWidth > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = current.offsetLeft + current.offsetWidth - strip.clientWidth;
		}
		this.markOverflow(pane);
		// cmux-style ring around a pane that is waiting for attention.
		pane.el.classList.toggle("attention", pane.tabs.some((tab) => tab.attention));
	}

	/** Rebuild the DOM tree from the layout tree (pane elements are reused). */
	private render() {
		// Which tabs are on screen now, before the tree is rebuilt: only those
		// may skip onShow afterwards. A tab new to the screen (a new pane's, or
		// one moved in from behind another) still gets onShow.
		const wasShown = new Set<TabView>();
		if (this.onScreen) {
			for (const pane of this.panes()) {
				const view = pane.active?.view;
				if (view?.el.isConnected && view.el.offsetWidth > 0) wasShown.add(view);
			}
		}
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
		for (const view of this.views()) this.moved.add(view);
		this.markFocus();
		// A front tab that was already on screen (a split adds a pane, a closed
		// pane takes its tabs with it) only refits rather than repainting every
		// cell, which with several panes made each split and close stall (#72).
		if (this.onScreen) {
			for (const pane of this.panes()) {
				const view = pane.active?.view;
				if (view && wasShown.has(view) && view.onRelayout) {
					if (this.moved.delete(view)) restoreScroll(view.el);
					view.onRelayout();
				} else if (view) this.reveal(view);
			}
		}
	}

	/** How many panes stand side by side at most. */
	panesAcross(): number {
		const across = (node: LayoutNode): number =>
			node.type === "pane" ? 1 : node.direction === "row" ? across(node.a) + across(node.b) : Math.max(across(node.a), across(node.b));
		return across(this.root);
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
