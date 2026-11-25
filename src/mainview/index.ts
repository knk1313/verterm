// View entry point: load the bootstrap, build the UI, wire the pieces together.

import type { KeyAction } from "../shared/config";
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
		toggleFilePanel: () => document.body.classList.toggle("filepanel-hidden"),
		openFolder: () => void workspaces.openFolder(),
		quickOpen: () => quickOpen(current().files, (path) => void workspaces.openFile(current(), path)),
		searchFiles: () => sidebar?.show("search"),
		find: () => layout().activeView?.find?.(),
		jumpToUnread: () => {
			if (!workspaces.notifications.jumpToUnread()) toast("未読の通知はありません");
		},
		toggleNotifications: () => workspaces.notifications.togglePanel(),
		openBrowser: () => void workspaces.openBrowser(current()),
	};
	bindShortcuts(boot.config.keys, isMac, {
		run: (action) => actions[action](),
		selectWorkspace: (index) => workspaces.select(index),
		selectTab: (index) => layout().selectTab(index),
	});

	startWatcher(workspaces, boot.config.preview.autoReload, () => sidebar?.render());

	const first = workspaces.create(boot.root);
	void workspaces.refreshGit(first.workspace);

	if (boot.smoke) {
		await runSmoke({ boot, workspaces, sidebar, first: first.workspace, terminal: first.terminal });
	}
}

main().catch((error) => {
	console.error(error);
	document.body.append(
		h("div.fatal", null, `Green を起動できませんでした: ${error instanceof Error ? error.message : String(error)}`),
	);
});
