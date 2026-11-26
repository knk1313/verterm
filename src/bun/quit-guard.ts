// Ask before quitting while tabs hold unsaved edits. The view reports which
// tabs are unsaved whenever that changes (PUT /api/unsaved); quitting (the
// Quit menu item, Cmd+Q) and closing the window are held back, and a native
// dialog lets the user keep the window or discard the edits.

import Electrobun, { Utils } from "electrobun/main";

/** Titles of the tabs with unsaved edits, as last reported by the view. */
let unsaved: string[] = [];
/** The user already chose to discard: let the quit through. */
let approved = false;
let asking = false;

export function setUnsaved(titles: string[]) {
	unsaved = titles;
}

/** Hold back quitting and closing the window while something is unsaved. */
export function installQuitGuard() {
	const hold = (event: { response?: { allow: boolean } }) => {
		if (approved || unsaved.length === 0) return;
		// The handler must answer synchronously; the dialog comes right after.
		event.response = { allow: false };
		if (!asking) void ask();
	};
	Electrobun.events.on("before-quit", hold);
	// The window's close button: with one window, closing it quits the app.
	Electrobun.events.on("will-close", hold);
}

async function ask() {
	asking = true;
	try {
		const names = unsaved.slice(0, 5).map((title) => `・${title}`);
		if (unsaved.length > names.length) names.push(`ほか ${unsaved.length - names.length} 件`);
		const { response } = await Utils.showMessageBox({
			type: "warning",
			title: "verTerm",
			// The message carries the list: on macOS the box did not show `detail` (seen in a real run).
			message: `未保存の変更があるタブが ${unsaved.length} 件あります。終了すると、保存していない変更は失われます。\n\n${names.join("\n")}`,
			buttons: ["キャンセル", "保存せずに終了"],
			defaultId: 0,
			cancelId: 0,
		});
		if (response !== 1) return;
		approved = true;
		Utils.quit();
	} finally {
		asking = false;
	}
}
