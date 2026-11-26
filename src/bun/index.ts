// Main process: start the local backend, open the window.

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { BrowserWindow, PATHS, Utils } from "electrobun/main";
import type { SmokeReport } from "../shared/config";
import { version } from "../../package.json";
import { installApplicationMenu } from "./menu";
import { installQuitGuard, setUnsaved } from "./quit-guard";
import { installAgentHook } from "./agent-hooks";
import { initLog } from "./log";
import { extendPath } from "./path-env";
import { expectedBackend } from "./pty";
import { installClaudeHook } from "./usage";
import { startServer } from "./server";
import { configProblem, defaultConfig, projectLayout, saveProjectLayouts, initialWorkspace, isDirectory, loadConfig, loadSession, rememberWorkspace, saveSession, updateConfig } from "./settings";

// GREEN_SMOKE=1 makes the view test itself and report back (scripts/smoke.mjs).
const smoke = process.env.GREEN_SMOKE === "1";
const SMOKE_TIMEOUT_MS = 240_000;

function finishSmoke(report: SmokeReport) {
	console.log(`GREEN_SMOKE_RESULT ${JSON.stringify(report)}`);
	const out = process.env.GREEN_SMOKE_OUT;
	if (out) {
		mkdirSync(dirname(resolve(out)), { recursive: true });
		writeFileSync(resolve(out), JSON.stringify(report, null, 2));
	}
	setTimeout(() => process.exit(report.ok ? 0 : 1), 200);
}

async function pickFolder(): Promise<string | null> {
	const picked = await Utils.openFileDialog({
		startingFolder: homedir(),
		canChooseFiles: false,
		canChooseDirectory: true,
		allowsMultipleSelection: false,
	});
	const choice = picked.find((path) => path.length > 0);
	return isDirectory(choice) ? choice : null;
}

// Smoke runs leave the user's ~/.green alone, the log included.
if (!smoke) initLog(`Green ${version} on ${process.platform} ${process.arch}, terminal backend ${expectedBackend()}`);
extendPath();
const config = loadConfig(smoke);
const workspace = initialWorkspace(config, smoke);

const server = startServer({
	config,
	defaults: defaultConfig(),
	configError: configProblem(),
	updateConfig: (edited) => updateConfig(config, edited, smoke),
	root: workspace,
	viewsDir: join(PATHS.VIEWS_FOLDER, "mainview"),
	token: crypto.randomUUID().replaceAll("-", ""),
	smoke,
	demo: smoke || process.env.GREEN_DEMO === "1",
	pickFolder,
	openExternal: (url) => void Utils.openExternal(url),
	// Smoke runs must not pop real notifications on the developer's desktop.
	notify: (title, body) => {
		if (!smoke && config.notifications.desktop) Utils.showNotification({ title, body });
	},
	fs: {
		// Smoke runs delete their own scratch files outright instead of
		// leaving them in the developer's Trash.
		moveToTrash: (path) => void (smoke ? rmSync(path, { recursive: true, force: true }) : Utils.moveToTrash(path)),
		revealInFolder: (path) => void Utils.showItemInFolder(path),
	},
	onFolderOpened: (path) => rememberWorkspace(path, smoke),
	onSmokeReport: finishSmoke,
	// An explicit GREEN_WORKSPACE means "open this", not "continue where I was".
	// Smoke runs neither read nor overwrite the user's session.
	loadSession: () => (smoke || process.env.GREEN_WORKSPACE || !config.session.restore ? null : loadSession()),
	saveSession: (session) => {
		if (!smoke && !process.env.GREEN_WORKSPACE) saveSession(session);
	},
	setUnsaved,
	projectLayout: (path) => projectLayout(path, smoke),
	saveProjects: (workspaces) => saveProjectLayouts(workspaces, smoke),
});

installApplicationMenu();
// Smoke runs leave the user's ~/.green alone, and must be able to exit whatever they left unsaved.
if (!smoke) {
	installQuitGuard();
	void installClaudeHook();
	void installAgentHook();
}

new BrowserWindow({
	title: "Green",
	url: server.url,
	frame: { width: 1360, height: 860, x: 120, y: 80 },
	// macOS: cmux-style chrome, traffic lights inset into the sidebar.
	// Windows/Linux keep the system title bar: "hiddenInset" there removes the
	// minimize / maximize / close buttons entirely.
	titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
});

console.log(`[green] workspace: ${workspace}`);
console.log(`[green] ui: http://127.0.0.1:${server.port}/ (token required)`);

if (smoke) {
	// If the view never reports back (e.g. the webview failed to load), fail loudly.
	setTimeout(() => {
		finishSmoke({
			ok: false,
			platform: process.platform,
			ptyBackend: "unknown",
			checks: [{ name: "report", ok: false, detail: `view did not report within ${SMOKE_TIMEOUT_MS / 1000}s` }],
		});
	}, SMOKE_TIMEOUT_MS);
}
