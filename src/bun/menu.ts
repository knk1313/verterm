import { ApplicationMenu, Utils } from "electrobun/main";

/** Without an Edit menu, Cmd+C / Cmd+V / Cmd+A do nothing inside a macOS webview. */
export function installApplicationMenu() {
	ApplicationMenu.setApplicationMenu([
		{
			submenu: [
				{ role: "about" },
				{ type: "separator" },
				{ role: "hide" },
				{ role: "hideOthers" },
				{ role: "showAll" },
				{ type: "separator" },
				// Our own item rather than the "quit" role, so that quitting goes
				// through Utils.quit() and its before-quit check (src/bun/quit-guard.ts).
				{ label: "Quit", action: "quit", accelerator: "q" },
			],
		},
		{
			label: "Edit",
			submenu: [
				{ role: "undo" },
				{ role: "redo" },
				{ type: "separator" },
				{ role: "cut" },
				{ role: "copy" },
				{ role: "paste" },
				{ role: "selectAll" },
			],
		},
		{
			label: "Window",
			submenu: [{ role: "minimize" }, { role: "zoom" }, { role: "toggleFullScreen" }],
		},
	]);
	ApplicationMenu.on("application-menu-clicked", (event) => {
		if ((event as { data?: { action?: string } }).data?.action === "quit") Utils.quit();
	});
}
