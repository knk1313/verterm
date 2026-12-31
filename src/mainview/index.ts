// View entry point: load the bootstrap, build the UI, wire the pieces together.

import { startWatchdog } from "./watchdog";
import type { FolderLayoutInfo, KeyAction, SessionState } from "../shared/config";
import { api } from "./api";
import { type Columns, columnWidth, fitColumns } from "./columns";
import { $, h } from "./dom";
import { icons } from "./icons";
import { jumpAnywhere } from "./jump";
import { cleanWorktrees } from "./clean-worktrees";
import { newParent } from "./new-parent";
import { newTask } from "./new-task";
import { setFocusHome, toast } from "./overlay";
import { type Command, commandPalette, quickOpen } from "./palette";
import { bindShortcuts, formatChord, refreshShortcuts } from "./shortcuts";
import { setupSidebar, type Sidebar } from "./sidebar";
import { setupStatusbar, type StatusBar } from "./statusbar";
import { toggleSettings } from "./settings";
import { runSmoke } from "./smoke";
import { serveControl } from "./control";
import { applyTheme } from "./theme";
import { setupUsage } from "./usage";
import { startWatcher } from "./watcher";
import { type Workspace, WorkspaceManager } from "./workspaces";
import { zoomText } from "./zoom";

/** Names shown in the command palette. */
const ACTION_TITLES: Record<KeyAction, string> = {
	newGroup: "新しいグループ",
	closeGroup: "グループを閉じる",
	nextGroup: "次のグループ",
	prevGroup: "前のグループ",
	moveGroupUp: "グループを上へ移動",
	moveGroupDown: "グループを下へ移動",
	newWorkspace: "新しいワークスペース",
	closeWorkspace: "ワークスペースを閉じる",
	nextWorkspace: "次のワークスペース",
	prevWorkspace: "前のワークスペース",
	moveWorkspaceLeft: "ワークスペースを左へ移動",
	moveWorkspaceRight: "ワークスペースを右へ移動",
	newTab: "新しいターミナル",
	closeTab: "タブを閉じる",
	nextTab: "次のタブ",
	prevTab: "前のタブ",
	splitRight: "右に分割",
	splitDown: "下に分割",
	focusLeft: "左のペインへ移動",
	focusRight: "右のペインへ移動",
	focusUp: "上のペインへ移動",
	focusDown: "下のペインへ移動",
	toggleSidebar: "グループ一覧の表示を切り替える",
	toggleFilePanel: "ファイルパネルの表示を切り替える",
	openFolder: "フォルダーを開く",
	quickOpen: "ファイルを名前で開く",
	searchFiles: "全文検索",
	find: "このタブの中を検索",
	jumpToUnread: "最新の未読通知へ移動",
	jumpAnywhere: "どこへでもジャンプ",
	toggleNotifications: "通知の一覧",
	openBrowser: "ブラウザーを右に開く",
	focusTerminal: "ターミナルにフォーカス",
	commandPalette: "コマンドパレット",
	zoomIn: "拡大",
	zoomOut: "縮小",
	zoomReset: "拡大率を元に戻す",
	clearTerminal: "ターミナルの画面を消去",
	toggleConversation: "会話の表示とターミナルを切り替える",
	openSettings: "設定",
	newTask: "作業ツリーで新しいタスク",
	cleanWorktrees: "作業ツリーを片付ける",
	newParent: "親エージェントを始める",
};

async function main() {
	const boot = await api.config();
	const isMac = boot.platform === "darwin";
	applyTheme(boot.config);
	document.body.classList.toggle("mac", isMac);
	if (boot.configError) toast(boot.configError, "error");

	let sidebar: Sidebar | null = null;
	let statusbar: StatusBar | null = null;
	// The main process asks before quitting while anything is unsaved; keep it told.
	let reportedUnsaved = "";
	const reportUnsaved = () => {
		const titles = workspaces.list.flatMap((workspace) =>
			workspaces.views(workspace).flatMap((view) => (view.dirty ? [`${workspace.root.name} — ${view.path ?? view.title}`] : [])),
		);
		const serialized = JSON.stringify(titles);
		if (serialized === reportedUnsaved) return;
		reportedUnsaved = serialized;
		api.reportUnsaved(titles).catch(() => {
			reportedUnsaved = ""; // try again on the next change
		});
	};
	// The native title bar is hidden, but other apps (activity trackers such
	// as ashiato) read the window's title: keep it on the folder of the
	// terminal the active workspace is in, "~/dev/repo — verTerm".
	// Starts unset: after a reload of the view, the native title may still name an old folder.
	let reportedTitle = "";
	const reportWindowTitle = () => {
		const cwd = workspaces.activity(workspaces.current.group).cwd;
		const title = cwd ? `${cwd} — verTerm` : "verTerm";
		if (title === reportedTitle) return;
		reportedTitle = title;
		api.setWindowTitle(title).catch(() => {
			reportedTitle = ""; // try again on the next change
		});
	};
	let columns: Columns | null = null;
	let across = 1;
	const workspaces = new WorkspaceManager(boot, $("stage"), $("tree-host"), () => {
		sidebar?.render();
		statusbar?.update();
		// Fitting measures the page: only when panes were split or joined, not on every status.
		const now = workspaces.current?.layout.panesAcross() ?? 1;
		if (now !== across) columns?.fit();
		across = now;
		reportUnsaved();
		reportWindowTitle();
	});
	sidebar = setupSidebar(workspaces, isMac, {
		openBrowser: (url) => workspaces.openBrowser(workspaces.current, url),
	});
	statusbar = setupStatusbar($("statusbar"), workspaces, () => boot.config.statusBar.show, boot.platform === "win32");
	// The `verterm` command's requests (src/bun/control.ts).
	serveControl(workspaces, () => taskHost());
	// Tell the main process this page still runs, so a frozen window is noticed (src/bun/watchdog.ts).
	startWatchdog(() => workspaces.current.layout.activeView?.kind ?? "none");

	const current = () => workspaces.current;
	const layout = () => current().layout;
	const taskHost = () => ({ platform: boot.platform, home: boot.home, shell: boot.config.terminal.shell ?? boot.defaultShell });
	const actions: Record<KeyAction, () => void> = {
		newWorkspace: () => workspaces.create(),
		closeWorkspace: () => workspaces.requestClose(current()),
		nextWorkspace: () => workspaces.cycle(1),
		prevWorkspace: () => workspaces.cycle(-1),
		moveWorkspaceLeft: () => workspaces.move(current(), workspaces.list.indexOf(current()) - 1),
		moveWorkspaceRight: () => workspaces.move(current(), workspaces.list.indexOf(current()) + 1),
		newGroup: () => void workspaces.newGroup(),
		closeGroup: () => workspaces.requestCloseGroup(current(), current().group),
		nextGroup: () => workspaces.cycleGroup(1),
		prevGroup: () => workspaces.cycleGroup(-1),
		moveGroupUp: () => workspaces.moveGroup(current(), current().group, current().groups.indexOf(current().group) - 1),
		moveGroupDown: () => workspaces.moveGroup(current(), current().group, current().groups.indexOf(current().group) + 1),
		newTab: () => layout().newTerminal(),
		closeTab: () => layout().closeActive(),
		nextTab: () => layout().cycleTab(1),
		prevTab: () => layout().cycleTab(-1),
		splitRight: () => layout().split("row"),
		splitDown: () => layout().split("column"),
		focusLeft: () => layout().focusDirection("left"),
		focusRight: () => layout().focusDirection("right"),
		focusUp: () => layout().focusDirection("up"),
		focusDown: () => layout().focusDirection("down"),
		toggleSidebar: () => document.body.classList.toggle("sidebar-hidden"),
		toggleFilePanel: () => {
			// Showing the panel also puts the keyboard in the tree (arrows, Enter).
			if (!document.body.classList.toggle("filepanel-hidden")) {
				sidebar?.show("files");
				current().explorer.focus();
			} else {
				layout().activeView?.focus?.();
			}
		},
		openFolder: () => void workspaces.openFolder(),
		quickOpen: () => quickOpen(current().files, (path) => void workspaces.openFile(current(), path), current().root.branch === null),
		searchFiles: () => sidebar?.show("search"),
		find: () => layout().activeView?.find?.(),
		jumpToUnread: () => {
			if (!workspaces.notifications.jumpToUnread()) toast("未読の通知はありません");
		},
		toggleNotifications: () => workspaces.notifications.togglePanel(),
		jumpAnywhere: () => jumpAnywhere(workspaces),
		openBrowser: () => void workspaces.openBrowser(current()),
		focusTerminal: () => layout().focusTerminal(),
		// With the folder's own commands, read now: the file may have changed since the folder was opened.
		commandPalette: () => {
			const workspace = current();
			void api
				.folderLayout(workspace.root.id)
				.catch(() => null)
				.then((folder) => commandPalette([...commands(), ...folderCommands(workspace, folder)]));
		},
		// PDFs and images zoom themselves; everything else follows the text size.
		zoomIn: () => zoom(1),
		zoomOut: () => zoom(-1),
		zoomReset: () => zoom(0),
		clearTerminal: () => layout().activeView?.clear?.(),
		openSettings: () => settings(),
		newTask: () => void newTask(workspaces, taskHost(), actions.cleanWorktrees),
		newParent: () => void newParent(workspaces, taskHost()),
		cleanWorktrees: () => void cleanWorktrees(workspaces, taskHost()),
		toggleConversation: () => {
			const view = layout().activeView;
			if (view?.toggleConversation) view.toggleConversation();
			else toast("このタブには Claude Code の会話がありません");
		},
	};
	// Hidden on Windows: the command it types is for a POSIX shell (see new-task.ts).
	const noTask = boot.platform === "win32";
	$("btn-new-task").hidden = noTask;
	$("btn-new-task").innerHTML = icons.branchPlus;
	$("btn-new-task").addEventListener("click", () => actions.newTask());
	const zoom = (direction: 1 | -1 | 0) => {
		const view = layout().activeView;
		if (view?.zoom) view.zoom(direction);
		else zoomText(direction);
	};
	const usage = setupUsage(
		$("usage"),
		() => boot.config.usage,
		() => void api.saveConfig(boot.config).catch((error) => toast(`設定を保存できませんでした: ${error instanceof Error ? error.message : String(error)}`, "error")),
	);
	const settings = (page?: string) =>
		toggleSettings(
			{
				boot,
				isMac,
				actionTitles: ACTION_TITLES,
				apply() {
					applyTheme(boot.config);
					refreshShortcuts();
					for (const workspace of workspaces.list) for (const view of workspaces.views(workspace)) view.configChanged?.();
					usage.redraw();
					statusbar?.redraw();
					drawJumpButton();
				},
				saved() {
					void usage.refresh();
					void current().explorer.refresh();
				},
			},
			page,
		);
	// The rail: each button does what its shortcut does. (The bell is wired by the sidebar, which knows the unread count.)
	const railButton = (id: string, icon: string, action: KeyAction) => {
		const button = $(id);
		button.innerHTML = icon;
		const chord = boot.config.keys[action]?.[0];
		button.title = `${ACTION_TITLES[action]}${chord ? `  (${formatChord(chord, isMac)})` : ""}`;
		button.addEventListener("click", () => actions[action]());
		return button;
	};
	const groupsButton = railButton("btn-groups", icons.layers, "toggleSidebar");
	// Pressed with the pointer, it does not keep the keyboard.
	groupsButton.addEventListener("click", (event) => event.detail > 0 && layout().activeView?.focus?.());
	railButton("btn-commands", icons.command, "commandPalette");
	railButton("btn-settings", icons.gear, "openSettings");
	const markGroups = () => groupsButton.setAttribute("aria-pressed", String(!document.body.classList.contains("sidebar-hidden")));
	new MutationObserver(markGroups).observe(document.body, { attributes: true, attributeFilter: ["class"] });
	markGroups();
	// The way into "jump anywhere" for the pointer, looking like the search box it opens.
	const drawJumpButton = () => {
		const chord = boot.config.keys.jumpAnywhere?.[0];
		const shortcut = chord ? formatChord(chord, isMac) : "";
		$("btn-jump").title = `${ACTION_TITLES.jumpAnywhere}${shortcut ? `  (${shortcut})` : ""}`;
		$("btn-jump").replaceChildren(h("span.jump-icon", { html: icons.search }), h("span.jump-label", null, "検索"), h("span.jump-shortcut", null, shortcut));
	};
	drawJumpButton();
	$("btn-jump").addEventListener("click", () => actions.jumpAnywhere());
	// Built on demand: the shortcuts shown follow the settings.
	const commands = (): Command[] =>
		(Object.keys(ACTION_TITLES) as KeyAction[])
			.filter((action) => action !== "commandPalette" && !(noTask && (action === "newTask" || action === "cleanWorktrees" || action === "newParent")))
			.map((action) => ({
				title: ACTION_TITLES[action],
				keywords: action,
				shortcut: boot.config.keys[action]?.[0] ? formatChord(boot.config.keys[action][0]!, isMac) : undefined,
				run: () => actions[action](),
			}));
	/** The command palette's entries for the workspace's folder: its commands, and saving or reopening its layout. */
	const folderCommands = (workspace: Workspace, folder: FolderLayoutInfo | null): Command[] => [
		...(folder?.commands ?? []).map((command) => ({
			title: `実行: ${command.name}`,
			keywords: `${command.command} ${command.source === "repo" ? ".verterm/layout.json" : "layouts.json"}`,
			run: () => workspaces.runFolderCommand(workspace, command, folder!),
		})),
		...(folder?.layout
			? [{ title: "このフォルダーのレイアウトで新しいワークスペースを開く", keywords: "layout folder", run: () => void workspaces.openFolderLayout(workspace.root, folder) }]
			: []),
		{ title: "今の分割をこのフォルダーのレイアウトとして保存（.verterm/layout.json）", keywords: "layout save repo", run: () => void workspaces.saveFolderLayout(workspace, "repo") },
		{ title: "今の分割を自分用のレイアウトとして保存（~/.verterm/layouts.json）", keywords: "layout save personal", run: () => void workspaces.saveFolderLayout(workspace, "personal") },
	];
	setFocusHome(() => {
		const view = layout().activeView;
		if (view) layout().takeKeyboard(view);
	});
	bindShortcuts(boot.config.keys, isMac, {
		run: (action) => actions[action](),
		selectWorkspace: (index) => workspaces.select(index),
		selectGroup: (index) => workspaces.selectGroup(index),
		selectTab: (index) => layout().selectTab(index),
	});

	startWatcher(workspaces, () => boot.config.preview.autoReload, () => sidebar?.render());

	// Every link opens in the built-in browser, next to what you are doing:
	// URLs in terminal output (ghostty-web calls window.open), links in a
	// Markdown preview, the usage pages. A browser tab has its own button for
	// handing a page to the system browser.
	window.open = (url) => {
		const target = String(url ?? "");
		if (/^https?:/i.test(target)) workspaces.openBrowser(current(), target);
		return null;
	};

	// Continue where the previous run stopped, or start with one terminal.
	const session = await api.session().catch(() => null);
	let first = null as ReturnType<typeof workspaces.create> | null;
	if (session) {
		for (const saved of session.workspaces) {
			// A session saved before groups existed has the one layout only.
			const created = workspaces.create(saved.root, saved.layout, undefined, saved.groups?.length ? { groups: saved.groups, active: saved.activeGroup ?? 0 } : undefined);
			first ??= created;
		}
		workspaces.select(session.active);
		if (session.sidebarWidth) $("sidebar").style.width = `${session.sidebarWidth}px`;
		if (session.panelWidth) $("filepanel").style.width = `${session.panelWidth}px`;
		document.body.classList.toggle("sidebar-hidden", session.sidebarHidden);
		document.body.classList.toggle("filepanel-hidden", session.panelHidden);
	}
	// With "restore" off, a launch starts clean; the folder's own layout is for reopening it later.
	first ??= boot.config.session.restore ? await workspaces.open(boot.root) : workspaces.create(boot.root);
	void workspaces.refreshGit(workspaces.current);
	// After the restore: the columns it hid were hidden by the person, not for want of room.
	columns = fitColumns(() => workspaces.current.layout.panesAcross());
	workspaces.onOpen = () => columns?.stepAside();
	// A group picked in the list, unless the click turns out to be the first of two (which rename it).
	$("groups").addEventListener("click", (event) => {
		if ((event.target as HTMLElement).closest(".group-row")) setTimeout(() => columns?.stepAside(), 400);
	});

	// Remember the layout whenever it settles, and once more as the window closes.
	let lastSaved = "";
	/** Saves that failed in a row, and when the next may be tried. */
	let saveFailures = 0;
	let saveAgainAt = 0;
	const saveSession = (closing = false) => {
		const state: SessionState = {
			version: 1,
			workspaces: workspaces.snapshot(),
			active: workspaces.list.indexOf(workspaces.current),
			// The width the person gave a column, also while a narrow window hides it or lays it over the panes.
			sidebarWidth: columnWidth($("sidebar")),
			panelWidth: columnWidth($("filepanel")),
			// What the person chose, not what a narrow window hid for them.
			sidebarHidden: columns!.hiddenByUser("sidebar"),
			panelHidden: columns!.hiddenByUser("filepanel"),
		};
		const serialized = JSON.stringify(state);
		if (serialized === lastSaved) return;
		// After a save that failed, wait before the next (see retry). Not as the window closes: that is the last chance.
		if (!closing && Date.now() < saveAgainAt) return;
		lastSaved = serialized;
		// Not saved (the request failed or was refused): forget it, so a later beat tries again rather
		// than wait for the layout to change. Later each time it fails again (4 s, 8 s, ... a minute at
		// most): a server that keeps refusing is not sent the whole state every beat.
		const retry = () => {
			if (lastSaved === serialized) lastSaved = "";
			saveFailures++;
			saveAgainAt = Date.now() + Math.min(60_000, 2000 * 2 ** saveFailures);
		};
		void api.saveSession(state).then((response) => {
			if (!response.ok) return retry();
			saveFailures = 0;
			saveAgainAt = 0;
		}, retry);
	};
	setInterval(() => saveSession(), 2000);
	window.addEventListener("pagehide", () => saveSession(true));

	// Milliseconds from navigation start until the UI is built (includes
	// downloading and evaluating the bundle).
	const uiReadyMs = Math.round(performance.now());

	if (boot.smoke) {
		await runSmoke({ boot, workspaces, sidebar, columns, first: first.workspace, terminal: first.terminal, uiReadyMs });
	}
}

main().catch((error) => {
	console.error(error);
	document.body.append(
		h("div.fatal", null, `verTerm を起動できませんでした: ${error instanceof Error ? error.message : String(error)}`),
	);
});
