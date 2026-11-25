// View entry point: load the bootstrap, build the UI, wire the pieces together.

import type { KeyAction, SessionState } from "../shared/config";
import { api } from "./api";
import { h } from "./dom";
import { toast } from "./overlay";
import { quickOpen } from "./palette";
import { bindShortcuts } from "./shortcuts";
import { setupSidebar, type Sidebar } from "./sidebar";
import { runSmoke } from "./smoke";
import { applyTheme } from "./theme";
import { startWatcher } from "./watcher";
import { WorkspaceManager } from "./workspaces";

const $ = (id: string) => document.getElementById(id) as HTMLElement;

async function main() {
	const boot = await api.config();
	const isMac = boot.platform === "darwin";
	applyTheme(boot.config);
	document.body.classList.toggle("mac", isMac);

	let sidebar: Sidebar | null = null;
	const workspaces = new WorkspaceManager(boot, $("stage"), $("tree-host"), () => sidebar?.render());
	sidebar = setupSidebar(workspaces, isMac, {
		openBrowser: (url) => workspaces.openBrowser(workspaces.current, url),
		openExternal: (url) => void api.openExternal(url).catch(console.error),
	});

	const current = () => workspaces.current;
	const layout = () => current().layout;
	const actions: Record<KeyAction, () => void> = {
		newWorkspace: () => workspaces.create(),
		closeWorkspace: () => workspaces.close(current()),
		nextWorkspace: () => workspaces.cycle(1),
		prevWorkspace: () => workspaces.cycle(-1),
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
		quickOpen: () => quickOpen(current().files, (path) => void workspaces.openFile(current(), path)),
		searchFiles: () => sidebar?.show("search"),
		find: () => layout().activeView?.find?.(),
		jumpToUnread: () => {
			if (!workspaces.notifications.jumpToUnread()) toast("未読の通知はありません");
		},
		toggleNotifications: () => workspaces.notifications.togglePanel(),
		openBrowser: () => void workspaces.openBrowser(current()),
		focusTerminal: () => layout().focusTerminal(),
	};
	bindShortcuts(boot.config.keys, isMac, {
		run: (action) => actions[action](),
		selectWorkspace: (index) => workspaces.select(index),
		selectTab: (index) => layout().selectTab(index),
	});

	startWatcher(workspaces, boot.config.preview.autoReload, () => sidebar?.render());

	// Links ghostty-web opens from terminal output (Cmd/Ctrl + click on a URL):
	// a local dev server goes to the built-in browser, anything else to the system one.
	window.open = (url) => {
		const target = String(url ?? "");
		if (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)([:/]|$)/i.test(target)) {
			workspaces.openBrowser(current(), target);
		} else if (/^https?:/i.test(target)) {
			void api.openExternal(target).catch(console.error);
		}
		return null;
	};

	// Continue where the previous run stopped, or start with one terminal.
	const session = await api.session().catch(() => null);
	let first = null as ReturnType<typeof workspaces.create> | null;
	if (session) {
		for (const saved of session.workspaces) {
			const created = workspaces.create(saved.root, saved.layout);
			first ??= created;
		}
		workspaces.select(session.active);
		if (session.sidebarWidth) $("sidebar").style.width = `${session.sidebarWidth}px`;
		if (session.panelWidth) $("filepanel").style.width = `${session.panelWidth}px`;
		document.body.classList.toggle("sidebar-hidden", session.sidebarHidden);
		document.body.classList.toggle("filepanel-hidden", session.panelHidden);
	}
	first ??= workspaces.create(boot.root);
	void workspaces.refreshGit(workspaces.current);

	// Remember the layout whenever it settles, and once more as the window closes.
	let lastSaved = "";
	const saveSession = () => {
		const state: SessionState = {
			version: 1,
			workspaces: workspaces.snapshot(),
			active: workspaces.list.indexOf(workspaces.current),
			sidebarWidth: $("sidebar").offsetWidth || null,
			panelWidth: $("filepanel").offsetWidth || null,
			sidebarHidden: document.body.classList.contains("sidebar-hidden"),
			panelHidden: document.body.classList.contains("filepanel-hidden"),
		};
		const serialized = JSON.stringify(state);
		if (serialized === lastSaved) return;
		lastSaved = serialized;
		void api.saveSession(state).catch(() => {});
	};
	setInterval(saveSession, 2000);
	window.addEventListener("pagehide", saveSession);

	// Milliseconds from navigation start until the UI is built (includes
	// downloading and evaluating the bundle).
	const uiReadyMs = Math.round(performance.now());

	if (boot.smoke) {
		await runSmoke({ boot, workspaces, sidebar, first: first.workspace, terminal: first.terminal, uiReadyMs });
	}
}

main().catch((error) => {
	console.error(error);
	document.body.append(
		h("div.fatal", null, `Green を起動できませんでした: ${error instanceof Error ? error.message : String(error)}`),
	);
});
