// Main process: start the local backend, open the window.

import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { BrowserWindow, PATHS, Utils } from "electrobun/main";
import type { SmokeReport } from "../shared/config";
import { version } from "../../package.json";
import { installApplicationMenu } from "./menu";
import { setDockIcon } from "./dock-icon";
import { installQuitGuard, setUnsaved } from "./quit-guard";
import { Watchdog } from "./watchdog";
import { installAgentHook } from "./agent-hooks";
import { initLog } from "./log";
import { removeLeftovers, VERTERM_HOME } from "./verterm-home";
import { ScrollbackStore, scrollbackEnabled, tidyScrollback } from "./scrollback";
import { extendPath } from "./path-env";
import { expectedBackend } from "./pty";
import { installClaudeHook } from "./usage";
import { startServer } from "./server";
import { PetMirror, petsBaseDir, smokePetsDir } from "./pets";
import { cliDir, ControlHub, installCli } from "./control";
import { configProblem, defaultConfig, projectLayout, saveProjectLayouts, initialWorkspace, isDirectory, loadConfig, loadSession, saveSession, updateConfig, workspaceFromEnv } from "./settings";
import { dlopen, FFIType } from "bun:ffi";
import { installWorktreeCopy } from "./worktree-copy";

// VERTERM_SMOKE=1 makes the view test itself and report back (scripts/smoke.mjs).
const smoke = process.env.VERTERM_SMOKE === "1";
// A full run takes up to about 220 s on the macOS CI, and a check that fails waits out its own time (20 s
// and more): past this limit the report holds none of the results.
// scripts/smoke.mjs waits longer than this, to have the report either way.
const SMOKE_TIMEOUT_MS = 420_000;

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
// Smoke runs: a made-up home folder, so the real hook script can be run against it (HOME=<it>).
const smokeHome = smoke ? mkdtempSync(join(tmpdir(), "verterm-smoke-home-")) : null;
if (!smoke) void removeLeftovers();
// The desktop pet's state files (see pets.ts). Smoke runs: in the made-up home, never the user's.
const pets = new PetMirror(smokeHome ? smokePetsDir(smokeHome) : petsBaseDir());
pets.removeLeftovers();
process.on("exit", () => pets.removeLeftovers(true));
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

// Notices a frozen window (src/bun/watchdog.ts). Not in smoke runs: their window
// is often behind others, where WebKit slows the page's timers.
const watchdog = new Watchdog();
if (!smoke) watchdog.start();

const server = startServer({
	config,
	defaults: defaultConfig(),
	configError: configProblem(),
	updateConfig: (edited) => {
		updateConfig(config, edited, smoke);
		// Turning the option off deletes what was kept, at once.
		if (!scrollbackEnabled(config)) scrollback.clear();
	},
	root: workspace,
	viewsDir: join(PATHS.VIEWS_FOLDER, "mainview"),
	token: crypto.randomUUID().replaceAll("-", ""),
	smoke,
	demo: smoke || process.env.VERTERM_DEMO === "1",
	smokeHome,
	pets,
	pickFolder,
	openExternal: (url) => void Utils.openExternal(url),
	// Smoke runs must not pop real notifications on the developer's desktop.
	notify: (title, body) => {
		if (!smoke && config.notifications.desktop) Utils.showNotification({ title, body });
	},
	fs: {
		// Smoke runs delete their own scratch files outright instead of
		// leaving them in the developer's Trash. One name stands for an item the
		// native call fails to move without a word (the check of files.ts must see it).
		moveToTrash: (path) => {
			if (!smoke) Utils.moveToTrash(path);
			else if (!path.endsWith("smoke-untrashable")) rmSync(path, { recursive: true, force: true });
		},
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
	onHeartbeat: (beat) => watchdog.beat(beat),
	// Called only by the view, which mainWindow (created below) loads.
	windowTitle: { get: () => mainWindow.title, set: (title) => mainWindow.setTitle(title) },
	// Reached only through /api/smoke/window-size, which the server answers in smoke runs alone.
	windowSize: {
		get: () => {
			const { width, height } = mainWindow.getFrame();
			return { width, height };
		},
		set: (width, height) => mainWindow.setSize(width, height),
	},
	projectLayout: (path) => projectLayout(path, smoke),
	saveProjects: (workspaces) => saveProjectLayouts(workspaces, smoke),
	scrollback,
	control: new ControlHub(),
	cliDir: cliDir(smokeHome ?? undefined),
});

installApplicationMenu();
// The `verterm` command, in ~/.verterm/bin (smoke runs: the made-up home folder's).
void installCli(cliDir(smokeHome ?? undefined)).catch((error) => console.error("[verterm] could not install the verterm command:", error));
// Smoke runs leave the user's ~/.verterm alone, and must be able to exit whatever they left unsaved.
if (!smoke) {
	installQuitGuard();
	void installClaudeHook();
	void installAgentHook();
	void installWorktreeCopy();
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
// The Dock shows Bun, not the bundle: give it the app's icon (src/bun/dock-icon.ts). Only an
// installed app has one (a dev run's Bun has no Resources next to it).
setDockIcon();
floatWindowForSmoke();

/**
 * Smoke runs save screenshots of the window to $VERTERM_SMOKE_SHOTS, so a
 * person or an agent can look at what the checks only measure. macOS only
 * (screencapture); elsewhere, and without the folder, nothing is saved.
 */
function snapshotWindow(name: string): string | null {
	const dir = process.env.VERTERM_SMOKE_SHOTS;
	if (!smoke || !dir || process.platform !== "darwin") return null;
	const file = join(dir, `${name}.png`);
	// By window number: captures the window even when another covers it, and
	// does not bring it to the front. Bringing it to the front took the keyboard
	// from the app the user was typing in, and their keys (an IME's composition
	// above all) then landed in the smoke test's terminal and broke its checks.
	const number = windowNumber();
	if (number !== null) {
		const byNumber = Bun.spawnSync(["screencapture", "-x", "-o", "-l", String(number), file]);
		// The exit code alone is not enough: an image that could not be made can still leave it at 0.
		if (byNumber.exitCode === 0 && existsSync(file) && statSync(file).size > 0) return file;
	}
	// screencapture -R takes whatever is on screen there: bring the window to
	// the front first, so a window covering it is not captured instead.
	mainWindow.activate();
	Bun.sleepSync(300);
	const { x, y, width, height } = mainWindow.getFrame();
	const result = Bun.spawnSync(["screencapture", "-x", "-R", `${Math.round(x)},${Math.round(y)},${Math.round(width)},${Math.round(height)}`, file]);
	return result.exitCode === 0 ? file : null;
}

/** Send a message to the main window's NSWindow (macOS, smoke runs only): the result, or null. */
function messageWindow(selectorName: string, argument?: number): number | null {
	try {
		const pointer = mainWindow.ptr;
		if (!pointer) return null;
		const objc = dlopen("/usr/lib/libobjc.A.dylib", {
			sel_registerName: { args: [FFIType.cstring], returns: FFIType.ptr },
			objc_msgSend: { args: [FFIType.ptr, FFIType.ptr, FFIType.i64], returns: FFIType.i64 },
		});
		try {
			const selector = objc.symbols.sel_registerName(Buffer.from(`${selectorName}\0`));
			return Number(objc.symbols.objc_msgSend(pointer, selector, argument ?? 0));
		} finally {
			objc.close();
		}
	} catch {
		return null;
	}
}

/** The main window's number for the window server (NSWindow.windowNumber), or null. */
function windowNumber(): number | null {
	const number = messageWindow("windowNumber");
	return number !== null && Number.isInteger(number) && number > 0 ? number : null;
}

/**
 * Smoke runs on macOS: keep the window above the others without taking the
 * keyboard. A covered window is throttled by WebKit (timers, animation
 * frames), and the PDF, preview and terminal checks then ran out of time while
 * the person at the machine used other apps.
 */
function floatWindowForSmoke() {
	if (smoke && process.platform === "darwin") mainWindow.setAlwaysOnTop(true);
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
