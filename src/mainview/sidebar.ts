// Left column: the workspace list. Right column: a panel that switches
// between the file tree, full-text search and git changes.

import { dragHandle } from "./drag";
import { h } from "./dom";
import { GitPanel } from "./git-panel";
import { icons } from "./icons";
import { SearchPanel } from "./search-panel";
import type { Workspace, WorkspaceManager } from "./workspaces";

const $ = (id: string) => document.getElementById(id) as HTMLElement;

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

	const row = h(
		`div.workspace${active ? ".active" : ""}`,
		{ title: `${workspace.root.path}${index < 9 ? `  (${jumpHint}${index + 1})` : ""}` },
		h(
			"div.workspace-title",
			null,
			unread ? h("span.workspace-dot") : null,
			h("span", null, workspace.layout.activeView?.title ?? workspace.root.display),
		),
		running
			? h(
					`div.workspace-meta.status${statusClass}`,
					null,
					h("span.workspace-icon", { html: icons.bolt }),
					`${running} · ${state}`,
				)
			: null,
		unread ? h("div.workspace-notice", null, unread.body || unread.title) : null,
		workspace.root.branch
			? h(
					"div.workspace-meta",
					null,
					h("span.workspace-icon", { html: icons.branch }),
					`${workspace.root.branch}${workspace.git?.files.length ? "*" : ""}`,
				)
			: null,
		h("div.workspace-meta", null, activity.cwd ?? workspace.root.display),
		pr
			? h(
					"div.workspace-meta",
					null,
					h("button.chip", { title: pr.title, onClick: stop(() => hooks.openBrowser(pr.url)) }, `PR #${pr.number}`),
					pr.draft ? "下書き" : pr.state === "OPEN" ? "オープン" : pr.state === "MERGED" ? "マージ済み" : "クローズ",
				)
			: null,
		activity.ports.length
			? h(
					"div.workspace-meta.ports",
					null,
					...activity.ports.map((port) =>
						h(
							"button.chip",
							{ title: `http://localhost:${port} を内蔵ブラウザーで開く`, onClick: stop(() => hooks.openBrowser(`http://localhost:${port}`)) },
							`:${port}`,
						),
					),
				)
			: null,
		h("button.workspace-close", { title: "ワークスペースを閉じる", html: icons.close, onClick: stop(() => manager.close(workspace)) }),
	);
	row.addEventListener("click", () => manager.switchTo(workspace));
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
		for (const [name, id] of tabs) $(id).classList.toggle("active", name === next);
		treeHost.hidden = next !== "files";
		search.el.hidden = next !== "search";
		git.el.hidden = next !== "git";
		$("files-actions").hidden = next !== "files";
		document.body.classList.remove("filepanel-hidden");
		if (next === "search") search.focus();
		if (next === "git") {
			git.render(manager.current.git); // what we know now; the refresh redraws it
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
			list.replaceChildren(
				...manager.list.map((workspace, index) => workspaceRow(workspace, index, manager, jumpHint, hooks)),
			);
			const current = manager.current;
			const unread = manager.notifications.unreadCount;
			bell.classList.toggle("has-unread", unread > 0);
			bell.title = unread > 0 ? `通知（未読 ${unread} 件）` : "通知";
			const changes = current.git?.files.length ?? 0;
			$("tab-git").dataset.count = changes > 0 ? String(Math.min(changes, 99)) : "";
			if (panel === "git") git.render(current.git);
		},
	};
}
