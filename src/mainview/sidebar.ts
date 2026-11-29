// Left column: the workspace list. Right column: a panel that switches
// between the file tree, full-text search and git changes.

import { dragHandle } from "./drag";
import { $, h, iconButton } from "./dom";
import { GitPanel } from "./git-panel";
import { icons } from "./icons";
import { SearchPanel } from "./search-panel";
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

function workspaceRow(
	workspace: Workspace,
	index: number,
	manager: WorkspaceManager,
	jumpHint: string,
	hooks: SidebarHooks,
) {
	const active = workspace === manager.current;
	const activity = manager.activity(workspace);
	const unread = manager.notifications.latestUnread(workspace);
	const pr = workspace.pullRequest;
	const stop = (run: () => void) => (event: MouseEvent) => {
		event.stopPropagation();
		run();
	};

	// "claude · Running" for an agent, "npm · Running" for any other foreground command.
	// When the agent reports its own state through hooks, that is exact;
	// otherwise the state is inferred from the process and its output.
	const reported = activity.agentState;
	const REPORTED = { running: "実行中", waiting: "入力待ち", done: "完了" } as const;
	const running = reported ? reported.agent.replace(/^./, (first) => first.toUpperCase()) : (activity.agent ?? activity.process);
	const state = reported ? REPORTED[reported.state] : activity.agent ? (activity.busy ? "Running" : unread ? "入力待ち" : "Idle") : "Running";
	const statusClass = reported ? `.agent-${reported.state}${reported.state === "running" ? ".busy" : ""}` : activity.busy ? ".busy" : "";

	const status = running
		? h(`span.workspace-meta.status${statusClass}`, null, h("span.workspace-icon", { html: icons.bolt }), `${running} · ${state}`)
		: null;
	// What the agent asks for or last said, from its transcript: a line of its own, up to two lines tall.
	const said = reported?.detail
		? h(
				`div.workspace-agent${reported.asking ? ".asking" : ""}`,
				{ title: reported.detail },
				h("span.workspace-icon", { html: reported.asking ? icons.warning : icons.bot }),
				h("span.workspace-agent-text", null, reported.detail),
			)
		: null;
	const notice = unread ? h("span.workspace-notice", null, unread.body || unread.title) : null;
	const branch = workspace.root.branch
		? h("span.workspace-meta", null, h("span.workspace-icon", { html: icons.branch }), `${workspace.root.branch}${workspace.git?.files.length ? "*" : ""}`)
		: null;
	const present = (...parts: (HTMLElement | null)[]) => parts.filter((part): part is HTMLElement => part !== null);
	const headline = present(notice ?? status ?? branch);
	const rest = present(
		notice ? status : null,
		notice || status ? branch : null,
		h("span.workspace-meta.cwd", null, activity.cwd ?? workspace.root.display),
		...activity.ports.map((port) =>
			h("button.chip", { title: `http://localhost:${port} を内蔵ブラウザーで開く`, onClick: stop(() => hooks.openBrowser(`http://localhost:${port}`)) }, `:${port}`),
		),
		pr
			? h(
					"button.chip",
					{ title: `${pr.title}（${pr.draft ? "下書き" : pr.state === "OPEN" ? "オープン" : pr.state === "MERGED" ? "マージ済み" : "クローズ"}）`, onClick: stop(() => hooks.openBrowser(pr.url)) },
					`PR #${pr.number}`,
				)
			: null,
	);

	// Not a button: it holds buttons of its own (ports, PR, close). Focusable instead.
	const row = h(
		`div.workspace${active ? ".active" : ""}`,
		{ title: `${workspace.root.path}${index < 9 ? `  (${jumpHint}${index + 1})` : ""}`, tabindex: "0", "aria-current": active ? "true" : undefined },
		h(
			"div.workspace-title",
			null,
			unread ? h("span.workspace-dot") : null,
			h("span", null, workspace.layout.activeView?.title ?? workspace.root.display),
		),
		// Every row is at least three lines tall, whatever it has to say: the title,
		// the most pressing thing (a notice, else what is running, else the branch),
		// and the rest on one line. An agent's own words add up to two more.
		h("div.workspace-line", null, ...(headline.length > 0 ? headline : [" "])),
		h("div.workspace-line", null, ...rest),
		said,
		iconButton(icons.close, "ワークスペースを閉じる", stop(() => manager.requestClose(workspace)), { className: "workspace-close" }),
	);
	row.addEventListener("click", () => manager.switchTo(workspace));
	row.addEventListener("keydown", (event) => {
		if (event.target !== row || (event.key !== "Enter" && event.key !== " ")) return;
		event.preventDefault();
		manager.switchTo(workspace);
	});
	return row;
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
		open: (path, line, column, length) => void manager.openFile(manager.current, path, { line, column, length }),
	});
	const git = new GitPanel({
		openDiff: (path) => void manager.openDiff(manager.current, path),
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
			git.render(manager.current.git, manager.current.gitFailed); // what we know now; the refresh redraws it
			void manager.refreshGit(manager.current);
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
		return (delta) => {
			sidebar.style.width = `${Math.min(640, Math.max(170, start + delta))}px`;
		};
	});
	const filePanel = $("filepanel");
	dragHandle($("panel-resizer"), "x", () => {
		const start = filePanel.getBoundingClientRect().width;
		// The handle is on the panel's left edge: dragging left makes it wider.
		return (delta) => {
			filePanel.style.width = `${Math.min(720, Math.max(210, start - delta))}px`;
		};
	});

	const jumpHint = isMac ? "⌘" : "Ctrl+Shift+";
	return {
		search,
		show,
		render() {
			// The rows are rebuilt on every change: put the keyboard back where it was
			// (the same row, and the same button in it).
			const focused = document.activeElement as HTMLElement | null;
			const oldRow = focused && list.contains(focused) ? focused.closest<HTMLElement>(".workspace") : null;
			const focusables = (row: Element) => [row, ...row.querySelectorAll("button")] as HTMLElement[];
			const rowAt = oldRow ? [...list.children].indexOf(oldRow) : -1;
			const inRow = oldRow ? focusables(oldRow).indexOf(focused!) : -1;
			list.replaceChildren(
				...manager.list.map((workspace, index) => workspaceRow(workspace, index, manager, jumpHint, hooks)),
			);
			const newRow = rowAt >= 0 ? list.children[Math.min(rowAt, list.children.length - 1)] : undefined;
			if (newRow) (focusables(newRow)[inRow] ?? (newRow as HTMLElement)).focus();
			const current = manager.current;
			const unread = manager.notifications.unreadCount;
			bell.classList.toggle("has-unread", unread > 0);
			bell.title = unread > 0 ? `通知（未読 ${unread} 件）` : "通知";
			const changes = current.git?.files.length ?? 0;
			$("tab-git").dataset.count = changes > 0 ? String(Math.min(changes, 99)) : "";
			// The badge is drawn by CSS only: say the count in the name too.
			$("tab-git").title = changes > 0 ? `変更（${changes} 件）` : "変更";
			if (panel === "git") git.render(current.git, current.gitFailed);
		},
	};
}
