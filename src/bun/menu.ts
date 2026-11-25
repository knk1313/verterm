import { ApplicationMenu } from "electrobun/main";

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
				{ role: "quit", accelerator: "q" },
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
}
