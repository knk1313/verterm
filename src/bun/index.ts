// Main process: start the local backend, open the window.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { BrowserWindow, PATHS, Utils } from "electrobun/main";
import type { SmokeReport } from "../shared/config";
import { version } from "../../package.json";
import { installApplicationMenu } from "./menu";
import { installQuitGuard, setUnsaved } from "./quit-guard";
import { installAgentHook } from "./agent-hooks";
import { initLog } from "./log";
import { VERTERM_HOME } from "./verterm-home";
import { ScrollbackStore, scrollbackEnabled, tidyScrollback } from "./scrollback";
import { extendPath } from "./path-env";
import { PROMPT_JUDGE, syncPromptJudge } from "./direct-prompt";
import { expectedBackend } from "./pty";
import { installClaudeHook } from "./usage";
import { startServer } from "./server";
import { configProblem, defaultConfig, projectLayout, saveProjectLayouts, initialWorkspace, isDirectory, loadConfig, loadSession, saveSession, updateConfig, workspaceFromEnv } from "./settings";

// VERTERM_SMOKE=1 makes the view test itself and report back (scripts/smoke.mjs).
const smoke = process.env.VERTERM_SMOKE === "1";
const SMOKE_TIMEOUT_MS = 240_000;

function finishSmoke(report: SmokeReport) {
	// Before the result is out: the smoke script may end the app as soon as it has it.
	scrollback.clear();
	console.log(`VERTERM_SMOKE_RESULT ${JSON.stringify(report)}`);
	const out = process.env.VERTERM_SMOKE_OUT;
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

// Smoke runs leave the user's ~/.verterm alone, the log included.
if (!smoke) initLog(`verTerm ${version} on ${process.platform} ${process.arch}, terminal backend ${expectedBackend()}`);
extendPath();
const config = loadConfig(smoke);
const workspace = initialWorkspace(config);

// Terminal text kept between launches. Smoke runs keep theirs in a scratch
// folder of their own (removed as they exit), never in ~/.verterm.
const scrollback = new ScrollbackStore(smoke ? mkdtempSync(join(tmpdir(), "verterm-smoke-scrollback-")) : join(VERTERM_HOME, "scrollback"));
// Prompts typed into Claude Code that verTerm's hook hands over (src/bun/direct-prompt.ts).
// Smoke runs: a made-up home folder, so the real hook script can be run against it (HOME=<it>).
const smokeHome = smoke ? mkdtempSync(join(tmpdir(), "verterm-smoke-home-")) : null;
const promptDir = smokeHome ? join(smokeHome, ".verterm", "prompt-judge") : PROMPT_JUDGE;
if (smokeHome) mkdirSync(promptDir, { recursive: true, mode: 0o700 });
if (!smoke) syncPromptJudge(config);
if (smoke) {
	process.on("exit", () => {
		scrollback.clear();
		if (smokeHome) rmSync(smokeHome, { recursive: true, force: true });
	});
} else {
	try {
		tidyScrollback(scrollback, config, loadSession());
	} catch (error) {
		console.error("[verterm] could not tidy the saved terminal text:", error);
	}
}

const server = startServer({
	config,
	defaults: defaultConfig(),
	configError: configProblem(),
	updateConfig: (edited) => {
		updateConfig(config, edited, smoke);
		// Turning the option off deletes what was kept, at once.
		if (!scrollbackEnabled(config)) scrollback.clear();
		if (!smoke) syncPromptJudge(config);
	},
	root: workspace,
	viewsDir: join(PATHS.VIEWS_FOLDER, "mainview"),
	token: crypto.randomUUID().replaceAll("-", ""),
	smoke,
	demo: smoke || process.env.VERTERM_DEMO === "1",
	promptDir,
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
	onSmokeReport: finishSmoke,
	onSmokeSnapshot: (name) => snapshotWindow(name),
	// An explicit VERTERM_WORKSPACE means "open this", not "continue where I was".
	// Smoke runs neither read nor overwrite the user's session.
	loadSession: () => (smoke || workspaceFromEnv || !config.session.restore ? null : loadSession()),
	saveSession: (session) => {
		if (!smoke && !workspaceFromEnv) saveSession(session);
	},
	setUnsaved,
	// Called only by the view, which mainWindow (created below) loads.
	windowTitle: { get: () => mainWindow.title, set: (title) => mainWindow.setTitle(title) },
	projectLayout: (path) => projectLayout(path, smoke),
	saveProjects: (workspaces) => saveProjectLayouts(workspaces, smoke),
	scrollback,
});

installApplicationMenu();
// Smoke runs leave the user's ~/.verterm alone, and must be able to exit whatever they left unsaved.
if (!smoke) {
	installQuitGuard();
	void installClaudeHook();
	void installAgentHook();
}

const mainWindow = new BrowserWindow({
	title: "verTerm",
	url: server.url,
	frame: { width: 1360, height: 860, x: 120, y: 80 },
	// macOS: cmux-style chrome, traffic lights inset into the sidebar.
	// Windows/Linux keep the system title bar: "hiddenInset" there removes the
	// minimize / maximize / close buttons entirely.
	titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
});

/**
 * Smoke runs save screenshots of the window to $VERTERM_SMOKE_SHOTS, so a
 * person or an agent can look at what the checks only measure. macOS only
 * (screencapture); elsewhere, and without the folder, nothing is saved.
 */
function snapshotWindow(name: string): string | null {
	const dir = process.env.VERTERM_SMOKE_SHOTS;
	if (!smoke || !dir || process.platform !== "darwin") return null;
	// screencapture -R takes whatever is on screen there: bring the window to
	// the front first, so a window covering it is not captured instead.
	mainWindow.activate();
	Bun.sleepSync(300);
	const { x, y, width, height } = mainWindow.getFrame();
	const file = join(dir, `${name}.png`);
	const result = Bun.spawnSync(["screencapture", "-x", "-R", `${Math.round(x)},${Math.round(y)},${Math.round(width)},${Math.round(height)}`, file]);
	return result.exitCode === 0 ? file : null;
}

console.log(`[verterm] workspace: ${workspace}`);
console.log(`[verterm] ui: http://127.0.0.1:${server.port}/ (token required)`);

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
