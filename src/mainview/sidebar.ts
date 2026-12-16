// Top bar: the workspaces, as tabs of one width. Left column: the terminals of
// the workspace in front, one row each. Right column: a panel that switches
// between the file tree, full-text search and git changes.

import { agentTitle } from "../shared/config";
import { columnMin } from "./columns";
import { dragHandle, trackDrag } from "./drag";
import { $, h, iconButton } from "./dom";
import { GitPanel } from "./git-panel";
import { icons } from "./icons";
import { SearchPanel } from "./search-panel";
import type { TerminalTab } from "./terminal";
import type { Workspace, WorkspaceManager } from "./workspaces";

export type SidePanel = "files" | "search" | "git";

export interface Sidebar {
	render(): void;
	show(panel: SidePanel): void;
	readonly search: SearchPanel;
}

export interface SidebarHooks {
	openBrowser(url: string): void;
}

const stop = (run: () => void) => (event: MouseEvent) => {
	event.stopPropagation();
	run();
};

/** A row that is not a button (it may hold buttons of its own): Enter and Space on the row itself press it. */
function pressable(row: HTMLElement, press: () => void) {
	row.addEventListener("click", press);
	row.addEventListener("keydown", (event) => {
		if (event.target !== row || (event.key !== "Enter" && event.key !== " ")) return;
		event.preventDefault();
		press();
	});
}

/** What a workspace's tab says about its terminals: the most pressing thing, and how many wait for the user. */
type WorkspaceState = "waiting" | "unread" | "running" | "idle";
const WORKSPACE_STATE: Record<WorkspaceState, string> = { waiting: "入力待ち", unread: "未読の通知あり", running: "実行中", idle: "" };

/**
 * A workspace's tab in the top bar. Every tab is the same size whatever it
 * says: the state mark, the folder's name (cut with an ellipsis), and a slot of
 * one width at the right end for the count of terminals waiting for the user
 * (the close button takes the slot while the pointer or the keyboard is on the tab).
 */
function workspaceTab(workspace: Workspace, index: number, manager: WorkspaceManager, jumpHint: string) {
	const active = workspace === manager.current;
	const terminals = manager.terminals(workspace);
	const waiting = terminals.filter((terminal) => terminal.status?.agentState?.state === "waiting").length;
	// An agent's own report is exact; without one, a foreground command printing output counts as working.
	const running = terminals.some(({ status }) => (status?.agentState ? status.agentState.state === "running" : status?.busy));
	const unread = manager.notifications.latestUnread(workspace);
	const state: WorkspaceState = waiting > 0 ? "waiting" : unread ? "unread" : running ? "running" : "idle";
	const name = workspace.root.name || workspace.root.display;
	const said = waiting > 0 ? `入力待ち ${waiting} 件` : WORKSPACE_STATE[state];
	// The tab has no room for a notice's words: they are in its tooltip (and in the terminal's row once the
	// workspace is in front), also when a terminal waiting for the user is what the mark shows.
	const tip = [waiting > 0 ? said : "", unread ? `${WORKSPACE_STATE.unread}: ${unread.body || unread.title}` : waiting > 0 ? "" : said].filter(Boolean).join("、");
	const hint = index < 9 ? `  (${jumpHint}${index + 1})` : "";
	const tab = h(
		`div.workspace${active ? ".active" : ""}`,
		{
			title: `${workspace.root.path}${tip ? ` — ${tip}` : ""}${hint}`,
			tabindex: "0",
			"aria-current": active ? "true" : undefined,
			"data-state": state,
		},
		h(`span.workspace-state.${state}`, { "aria-hidden": "true" }),
		h("span.workspace-name", null, name),
		// The mark and the count are drawn only: said in words for a screen reader.
		said ? h("span.offscreen", null, said) : null,
		// Always there, so the name ends at the same place on every tab.
		h(
			"span.workspace-slot",
			null,
			h("span.workspace-badge", { "aria-hidden": "true" }, waiting > 0 ? `待ち ${waiting > 9 ? "9+" : waiting}` : ""),
			iconButton(icons.close, "ワークスペースを閉じる", stop(() => manager.requestClose(workspace)), { className: "workspace-close" }),
		),
	);
	pressable(tab, () => manager.switchTo(workspace));
	return tab;
}

const REPORTED = { running: "実行中", waiting: "入力待ち", done: "完了" } as const;

/**
 * A terminal's row in the left column. Every row is the same height whatever
 * it has to say: what runs there and its state, the branch and folder the
 * shell is in (each terminal's own: they may be in different worktrees), and
 * two lines for what the agent asks or last said (or an unread notice).
 */
function terminalRow(workspace: Workspace, terminal: TerminalTab, manager: WorkspaceManager, hooks: SidebarHooks) {
	const status = terminal.status;
	const active = workspace.layout.activeView === terminal;
	const unread = manager.notifications.latestUnreadOf(terminal);

	// "claude" and "実行中" for an agent, "npm" and "Running" for any other foreground command.
	// When the agent reports its own state through hooks, that is exact;
	// otherwise the state is inferred from the process and its output.
	const reported = status?.agentState ?? null;
	const running = reported ? agentTitle(reported.agent) : (status?.agent ?? status?.process ?? null);
	const state = reported ? REPORTED[reported.state] : status?.agent ? (status.busy ? "Running" : unread ? "入力待ち" : "Idle") : running ? "Running" : "";
	const stateClass = reported ? `.agent-${reported.state}${reported.state === "running" ? ".busy" : ""}` : status?.busy ? ".busy" : "";

	// The shell's own repository (see TerminalStatus.root); until it reports, the workspace's.
	const root = status?.root ?? workspace.root;
	const changed = root.id === workspace.root.id && (workspace.git?.files.length ?? 0) > 0;
	const branch = root.branch
		? h(
				"span.terminal-row-meta.branch",
				{ title: root.branch },
				h("span.terminal-row-icon", { html: icons.branch }),
				h("span.terminal-row-text", null, `${root.branch}${changed ? "*" : ""}`),
			)
		: null;

	// What the agent asks for or last said, from its transcript; else the notice nobody has read yet.
	const detail = reported?.detail ?? (unread ? unread.body || unread.title : null);
	const detailKind = reported?.detail ? (reported.asking ? ".asking" : "") : unread ? ".notice" : "";
	const row = h(
		`div.terminal-row${active ? ".active" : ""}`,
		{ tabindex: "0", "aria-current": active ? "true" : undefined, title: status?.cwdPath ?? workspace.root.path, "data-pane": terminal.scrollbackId },
		h(
			"div.terminal-row-title",
			null,
			unread ? h("span.terminal-row-dot", { title: "通知あり", role: "img", "aria-label": "通知あり" }) : null,
			h("span.terminal-row-name", null, running ?? "シェル"),
			h(`span.terminal-row-state${stateClass}`, null, state),
		),
		h(
			"div.terminal-row-line",
			null,
			branch,
			h("span.terminal-row-meta.cwd", null, status?.cwd ?? workspace.root.display),
			...(status?.ports ?? []).map((port) =>
				h("button.chip", { title: `http://localhost:${port} を内蔵ブラウザーで開く`, onClick: stop(() => hooks.openBrowser(`http://localhost:${port}`)) }, `:${port}`),
			),
		),
		// Always two lines tall, with or without words.
		h(
			`div.terminal-row-detail${detailKind}`,
			detail ? { title: detail } : null,
			detail ? h("span.terminal-row-icon", { html: reported?.detail ? (reported.asking ? icons.warning : icons.bot) : icons.bell }) : null,
			detail ? h("span.terminal-row-detail-text", null, detail) : null,
		),
	);
	pressable(row, () => {
		workspace.layout.revealView(terminal);
		terminal.focus?.();
	});
	return row;
}

/** The line above the terminals: the workspace's folder, what programs set with `verterm status set`, and its pull request. */
function workspaceInfo(workspace: Workspace, hooks: SidebarHooks): HTMLElement[] {
	const pr = workspace.pullRequest;
	return [
		h("span.workspace-info-folder", { title: workspace.root.path }, workspace.root.display),
		// In the order set (src/mainview/control.ts).
		...[...workspace.status].map(([key, text]) => h("span.script-status", { title: `${key}: ${text}` }, text)),
		...(pr
			? [
					h(
						"button.chip",
						{ title: `${pr.title}（${pr.draft ? "下書き" : pr.state === "OPEN" ? "オープン" : pr.state === "MERGED" ? "マージ済み" : "クローズ"}）`, onClick: () => hooks.openBrowser(pr.url) },
						`PR #${pr.number}`,
					),
				]
			: []),
	];
}

/**
 * Replace a list's rows with new ones, and put the keyboard back where it was:
 * on the row of the same item (after a reorder it is somewhere else), and on
 * the same button in it. The rows are rebuilt on every change.
 */
function redraw<Item extends object>(list: HTMLElement, selector: string, owners: WeakMap<Element, Item>, items: Item[], build: (item: Item, index: number) => HTMLElement) {
	const focused = document.activeElement as HTMLElement | null;
	const oldRow = focused && list.contains(focused) ? focused.closest<HTMLElement>(selector) : null;
	const focusables = (row: Element) => [row, ...row.querySelectorAll("button")] as HTMLElement[];
	const oldIndex = oldRow ? [...list.children].indexOf(oldRow) : -1;
	const inRow = oldRow ? focusables(oldRow).indexOf(focused!) : -1;
	const owner = oldRow ? owners.get(oldRow) : undefined;
	list.replaceChildren(
		...items.map((item, index) => {
			const row = build(item, index);
			owners.set(row, item);
			return row;
		}),
	);
	const rowAt = owner && items.includes(owner) ? items.indexOf(owner) : oldIndex;
	const newRow = rowAt >= 0 ? list.children[Math.min(rowAt, list.children.length - 1)] : undefined;
	// Without scrolling the list to it: the list stays where the user left it.
	if (newRow) (focusables(newRow)[inRow] ?? (newRow as HTMLElement)).focus({ preventScroll: true });
}

/** Pixels from the strip's left or right edge within which a drag scrolls it. */
const AUTO_SCROLL_EDGE = 28;

function trackWorkspaceDrag(down: MouseEvent, workspace: Workspace, list: HTMLElement, manager: WorkspaceManager) {
	const tabs = () => [...list.children] as HTMLElement[];
	trackDrag<{ before: number }>(down, {
		label: () => ({ icon: icons.folder, title: workspace.root.display }),
		targetAt(x, y) {
			const box = list.getBoundingClientRect();
			if (y < box.top || y > box.bottom) return null;
			// Near an end of a strip wider than the bar: bring the tabs beyond it into view.
			if (x < box.left + AUTO_SCROLL_EDGE) list.scrollLeft -= 12;
			else if (x > box.right - AUTO_SCROLL_EDGE) list.scrollLeft += 12;
			// Between which tabs: before the first tab whose middle is right of the pointer.
			const before = tabs().filter((tab) => {
				const rect = tab.getBoundingClientRect();
				return rect.left + rect.width / 2 < x;
			}).length;
			const from = manager.list.indexOf(workspace);
			// Either side of the tab itself: it would stay where it is.
			return before === from || before === from + 1 ? null : { before };
		},
		marker({ before }) {
			const all = tabs();
			const tab = all[Math.min(before, all.length - 1)]!.getBoundingClientRect();
			// A line on the edge between the two tabs (after the last one, at the end).
			// Kept inside the strip's visible part: the tab may have scrolled out of it.
			const box = list.getBoundingClientRect();
			const x = Math.min(Math.max(before < all.length ? tab.left - 1 : tab.right - 1, box.left), box.right - 2);
			return { box: new DOMRect(x, tab.top + 4, 2, tab.height - 8), bar: true };
		},
		drop({ before }) {
			const from = manager.list.indexOf(workspace);
			manager.move(workspace, before > from ? before - 1 : before);
		},
	});
}

/** Wire the sidebar's buttons, panels and resizers. */
export function setupSidebar(manager: WorkspaceManager, isMac: boolean, hooks: SidebarHooks): Sidebar {
	const sidebar = $("sidebar");
	const list = $("workspaces");
	const bell = $("btn-notifications");
	const panelHost = $("panel-host");
	const treeHost = $("tree-host");
	let panel: SidePanel = "files";

	const search = new SearchPanel({
		files: () => manager.current.files,
		// In the workspace in front, but the searched folder's file: after a switch to another workspace
		// (or a `cd` that moved this one's folder), the same relative path there is another file.
		open: (files, path, line, column, length) => void manager.openFile(manager.current, path, { line, column, length }, files),
	});
	const git = new GitPanel({
		openDiff: (path) => void manager.openDiff(manager.current, path),
		openCommitDiff: (commit, shortHash, path) => void manager.openCommitDiff(manager.current, commit, shortHash, path),
		openFile: (path) => void manager.openFile(manager.current, path),
	});
	panelHost.append(search.el, git.el);

	const button = (id: string, icon: string, onClick: () => void) => {
		$(id).innerHTML = icon;
		$(id).addEventListener("click", onClick);
	};
	button("btn-new-workspace", icons.plus, () => manager.create());
	button("btn-notifications", icons.bell, () => manager.notifications.togglePanel());
	button("btn-open-folder", icons.folderOpen, () => void manager.openFolder());
	button("btn-refresh", icons.refresh, () => {
		void manager.current.explorer.refresh();
		void manager.refreshGit(manager.current);
		if (panel === "git") void git.refreshHistory(true, manager.current.files);
	});
	button("btn-new-file", icons.newFile, () => manager.current.explorer.beginCreateHere("create-file"));
	button("btn-new-folder", icons.newFolder, () => manager.current.explorer.beginCreateHere("create-dir"));

	const tabs: [SidePanel, string, string, string][] = [
		["files", "tab-files", icons.files, "ファイル"],
		["search", "tab-search", icons.search, "検索"],
		["git", "tab-git", icons.git, "変更"],
	];
	const show = (next: SidePanel) => {
		panel = next;
		for (const [name, id] of tabs) {
			$(id).classList.toggle("active", name === next);
			$(id).setAttribute("aria-pressed", String(name === next));
		}
		treeHost.hidden = next !== "files";
		search.el.hidden = next !== "search";
		git.el.hidden = next !== "git";
		$("files-actions").hidden = next !== "files";
		document.body.classList.remove("filepanel-hidden");
		if (next === "search") search.focus();
		if (next === "git") {
			git.render(manager.current.git, manager.current.gitFailed, manager.current.files); // what we know now; the refresh redraws it
			void manager.refreshGit(manager.current);
			void git.refreshHistory(true, manager.current.files);
		}
	};
	for (const [name, id, icon, title] of tabs) {
		$(id).innerHTML = icon;
		$(id).title = title;
		$(id).addEventListener("click", () => show(name));
	}
	show("files");

	dragHandle($("sidebar-resizer"), "x", () => {
		const start = sidebar.getBoundingClientRect().width;
		const minWidth = columnMin("sidebar");
		return (delta) => {
			sidebar.style.width = `${Math.min(640, Math.max(minWidth, start + delta))}px`;
		};
	});
	const filePanel = $("filepanel");
	dragHandle($("panel-resizer"), "x", () => {
		const start = filePanel.getBoundingClientRect().width;
		const minWidth = columnMin("filepanel");
		// The handle is on the panel's left edge: dragging left makes it wider.
		return (delta) => {
			filePanel.style.width = `${Math.min(720, Math.max(minWidth, start - delta))}px`;
		};
	});

	/** Which workspace each tab stands for, and which terminal each row (they are rebuilt; the lists may have changed since). */
	const tabOwners = new WeakMap<Element, Workspace>();
	const rowOwners = new WeakMap<Element, TerminalTab>();
	const terminalList = $("terminals");
	const info = $("workspace-info");
	const overflow = $("workspace-overflow");
	// Drag a tab to reorder the workspaces. Listened for on the strip, not the
	// tabs: they are rebuilt whenever anything they show changes, mid-drag too.
	list.addEventListener("mousedown", (event) => {
		const target = event.target as Element;
		const tab = target.closest<HTMLElement>(".workspace");
		if (event.button !== 0 || !tab || target.closest("button")) return;
		const workspace = tabOwners.get(tab);
		if (workspace && manager.list.includes(workspace)) trackWorkspaceDrag(event, workspace, list, manager);
	});

	/** The tabs cut off by an end of the strip (or wholly beyond it). */
	const cutOff = () => {
		const box = list.getBoundingClientRect();
		return ([...list.children] as HTMLElement[]).filter((tab) => {
			const rect = tab.getBoundingClientRect();
			return rect.left < box.left - 1 || rect.right > box.right + 1;
		});
	};
	/** Scroll the strip (never an ancestor) just far enough to show `tab` whole. */
	const bringIntoView = (tab: HTMLElement) => {
		const box = list.getBoundingClientRect();
		const rect = tab.getBoundingClientRect();
		if (rect.left < box.left) list.scrollLeft += rect.left - box.left;
		else if (rect.right > box.right) list.scrollLeft += rect.right - box.right;
	};
	/**
	 * With more tabs than fit, the strip scrolls sideways. Its cut-off ends fade,
	 * and a button after it says how many tabs are out of view and how many of
	 * those wait for the user, so that a workspace asking something is never
	 * out of sight without a word.
	 */
	const markOverflow = () => {
		list.classList.toggle("more-left", list.scrollLeft > 1);
		list.classList.toggle("more-right", list.scrollLeft + list.clientWidth < list.scrollWidth - 1);
		// Nothing to measure tab by tab when the strip shows them all.
		const hidden = list.scrollWidth > list.clientWidth + 1 ? cutOff() : [];
		const waiting = hidden.filter((tab) => tab.dataset.state === "waiting").length;
		const label = hidden.length === 0 ? "" : `ほか ${hidden.length}${waiting > 0 ? ` · 待ち ${waiting}` : ""}`;
		// Only when it changed: this runs on every scroll step.
		if (overflow.textContent !== label) overflow.textContent = label;
		overflow.hidden = hidden.length === 0;
		overflow.classList.toggle("waiting", waiting > 0);
		overflow.title = waiting > 0 ? `表示しきれていないワークスペース ${hidden.length} 件（うち入力待ち ${waiting} 件）` : `表示しきれていないワークスペース ${hidden.length} 件`;
	};
	// Measured once per frame at most, after the frame's changes: a redraw comes with every status a terminal reports.
	let overflowQueued = false;
	const queueOverflow = () => {
		if (overflowQueued) return;
		overflowQueued = true;
		requestAnimationFrame(() => {
			overflowQueued = false;
			markOverflow();
		});
	};
	list.addEventListener("scroll", queueOverflow, { passive: true });
	new ResizeObserver(queueOverflow).observe(list);
	// A mouse wheel turns up and down: here that moves the strip sideways.
	list.addEventListener(
		"wheel",
		(event) => {
			if (list.scrollWidth <= list.clientWidth || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
			event.preventDefault();
			list.scrollLeft += event.deltaY;
		},
		{ passive: false },
	);
	// To the first tab out of view that waits for the user, else the next one along.
	overflow.addEventListener("click", () => {
		const hidden = cutOff();
		const next = hidden.find((tab) => tab.dataset.state === "waiting") ?? hidden.find((tab) => tab.getBoundingClientRect().left >= list.getBoundingClientRect().left) ?? hidden[0];
		if (next) bringIntoView(next);
	});

	const jumpHint = isMac ? "⌘" : "Ctrl+Shift+";
	/** What the workspace's own line last showed: it is rebuilt only when that changed, so its buttons keep the keyboard and their clicks. */
	let infoShown = "";
	/** The workspace whose tab was last brought into view (a switch scrolls to its tab; a redraw does not). */
	let shown: Workspace | null = null;
	return {
		search,
		show,
		render() {
			const current = manager.current;
			redraw(list, ".workspace", tabOwners, manager.list, (workspace, index) => workspaceTab(workspace, index, manager, jumpHint));
			if (shown !== current) {
				shown = current;
				const tab = list.children[manager.list.indexOf(current)] as HTMLElement | undefined;
				if (tab) bringIntoView(tab);
			}
			queueOverflow();
			const pr = current.pullRequest;
			const infoNow = JSON.stringify([current.root.path, current.root.display, [...current.status], pr && [pr.number, pr.title, pr.state, pr.draft, pr.url]]);
			if (infoNow !== infoShown) {
				infoShown = infoNow;
				info.replaceChildren(...workspaceInfo(current, hooks));
			}
			redraw(terminalList, ".terminal-row", rowOwners, manager.terminals(current), (terminal) => terminalRow(current, terminal, manager, hooks));
			const unread = manager.notifications.unreadCount;
			bell.classList.toggle("has-unread", unread > 0);
			bell.title = unread > 0 ? `通知（未読 ${unread} 件）` : "通知";
			const changes = current.git?.files.length ?? 0;
			$("tab-git").dataset.count = changes > 0 ? String(Math.min(changes, 99)) : "";
			// The badge is drawn by CSS only: say the count in the name too.
			$("tab-git").title = changes > 0 ? `変更（${changes} 件）` : "変更";
			if (panel === "git") git.render(current.git, current.gitFailed, current.files);
		},
	};
}
