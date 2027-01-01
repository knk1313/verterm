// Self-test that runs inside the real webview when the app is launched with
// VERTERM_SMOKE=1 (see scripts/smoke.mjs). It drives the same objects the UI
// uses and posts the result back to the Bun process.
//
// Scratch files are created inside the workspace (samples/) under names
// starting with "smoke-" and removed at the end.

import { parseConversation, readEntries } from "../shared/conversation";
import { readBeat } from "../shared/watchdog";
import { MAX_SEND_TEXT, parseControlRequest } from "../shared/control";
import { parseLsof, unescapeLsof } from "../shared/lsof-name";
import { configOverrides, sameJson, MAX_SCROLLBACK_LINES, parseGitRefs, withoutResume, type ClientBootstrap, type FolderLayoutSpec, type FsOperation, type GitWorktree, type LayoutState, type SmokeReport, type TabState } from "../shared/config";
import { contrast, hexChannels, onColor, readableOn } from "../shared/color";
import { THEMES } from "../shared/themes";
import { Ghostty, init, Terminal } from "ghostty-web";
import { readRows } from "./terminal-search";
import { api, ConflictError, smokeTerminals } from "./api";
import { shellQuote } from "../shared/shell-quote";
import { cleanCommand, folderOf, keepReason, treeState } from "./clean-worktrees";
import { branchNameError, setupError, taskCommand } from "./new-task";
import { phaseOf } from "./tasks";
import { type Columns, columnMin, columnWidth } from "./columns";
import { parseTexLog, splitCommand, texRootComment } from "../shared/tex";
import { contextMenu, overlayClosed, overlayOpened, toast, toastDuration } from "./overlay";
import { createFindBar } from "./findbar";
import { h } from "./dom";
import { type Dropped, importDropped, numbered } from "./file-import";
import { commandPalette, rankFiles } from "./palette";
import { formatChord } from "./shortcuts";
import type { TabView } from "./layout";
import type { Sidebar } from "./sidebar";
import { PTY_RESIZE_MS, type TerminalTab, writeKeepingView } from "./terminal";
import { glyphX } from "./terminal-glyphs";
import { resizeWithCursorRepair } from "./terminal-render";
import { attachMouseButtonReporting, attachMouseWheelReporting } from "./terminal-mouse";
import { fixWideSpacing, layoutComposition, selectedText } from "./terminal-input";
import type { MarkdownTab } from "./viewers/markdown";
import { findAnchor, renderMarkdown } from "./viewers/markdown-render";
import { debounce, throttle } from "./settle";
import { terminalKey } from "./keys";
import { boxText, readAgentScreen } from "./agent-screen";
import { indentOf } from "./viewers/indent";
import { decodeText, fileKey } from "./viewers/shared";
import type { TextTab } from "./viewers/text";
import { normalizeUrl } from "./viewers/browser";
import { inspectCanvas, type PdfTab } from "./viewers/pdf";
import type { Workspace, WorkspaceManager } from "./workspaces";
import { describeKey } from "./watchdog";
import { textScale, zoomText } from "./zoom";

export interface SmokeTargets {
	boot: ClientBootstrap;
	workspaces: WorkspaceManager;
	sidebar: Sidebar;
	columns: Columns;
	first: Workspace;
	terminal: TerminalTab;
	uiReadyMs: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
	return Promise.race([
		promise,
		new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms / 1000}s: ${what}`)), ms)),
	]);
}

/** Where a glyph's ink starts (left and top, in pixels) in an RGBA area, against its background colour. */
function inkBox(data: Uint8ClampedArray, width: number, height: number, background: number[]): { left: number; top: number } | null {
	const contrast = (x: number, y: number) => {
		const at = (y * width + x) * 4;
		return Math.abs(data[at]! - background[0]!) + Math.abs(data[at + 1]! - background[1]!) + Math.abs(data[at + 2]! - background[2]!);
	};
	// Against the strongest ink here, not a fixed amount: how faint a glyph's smoothed fringe
	// (Windows) is depends on the theme's background.
	let strongest = 0;
	for (let x = 0; x < width; x++) for (let y = 0; y < height; y++) strongest = Math.max(strongest, contrast(x, y));
	const least = Math.max(90, strongest / 4);
	const inked = (x: number, y: number) => contrast(x, y) > least;
	let left = -1;
	for (let x = 0; x < width && left < 0; x++) for (let y = 0; y < height; y++) if (inked(x, y)) { left = x; break; }
	if (left < 0) return null;
	let top = -1;
	for (let y = 0; y < height && top < 0; y++) for (let x = 0; x < width; x++) if (inked(x, y)) { top = y; break; }
	return { left, top };
}

/**
 * Saves a screenshot of the window to smoke-shots/<name>.png (macOS). The
 * checks measure; these are for looking at the screens by eye after a UI change.
 */
async function shot(name: string) {
	await sleep(150); // let the change reach the screen
	await api.smokeSnapshot(name).catch(() => null);
}

/** Poll until `probe` returns something truthy. */
async function until<T>(what: string, probe: () => T | null | undefined | false | Promise<T | null | undefined | false>, ms = 20_000): Promise<T> {
	const deadline = Date.now() + ms;
	for (;;) {
		// Await so an async probe is retried on a false result instead of passing on its (truthy) promise.
		const value = await probe();
		if (value) return value;
		if (Date.now() > deadline) throw new Error(`timed out after ${ms / 1000}s: ${what}`);
		await sleep(150);
	}
}

function expect(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

/** The row, in the left column, of the group that holds a terminal (only the groups of the workspace in front have one). */
const rowOf = (terminal: TerminalTab) => document.querySelector<HTMLElement>(`#groups .group-row[data-panes~="${terminal.scrollbackId}"]`);
/** A workspace's tab in the top bar. */
const tabOf = (workspaces: WorkspaceManager, workspace: Workspace) => document.querySelectorAll<HTMLElement>("#workspaces .workspace")[workspaces.list.indexOf(workspace)] ?? null;

/** A left-button mouse event at a point, as the pointer would make it (for drags: the button is held until mouseup). */
function pointer(type: string, x: number, y: number) {
	return new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, buttons: type === "mouseup" || type === "click" ? 0 : 1, clientX: x, clientY: y });
}

/** Esc pressed with nothing particular focused (a drag listens for it on the window). */
function pressEscape() {
	window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
}

export async function runSmoke({ boot, workspaces, sidebar, columns, first, terminal, uiReadyMs }: SmokeTargets) {
	const checks: SmokeReport["checks"] = [];
	// The terminal checks report made-up agents and type into the terminal: a conversation must not come over it by itself.
	boot.config.conversation.auto = false;
	const isWindows = boot.platform === "win32";
	const isMac = boot.platform === "darwin";
	// How long to wait for the shell to answer in the terminal checks. Other builds and
	// smoke runs on the same machine (or a busy CI runner) slowed it past 10 s.
	const TERMINAL_WAIT_MS = 20_000;
	const files = first.files;
	const layout = first.layout;
	let backend = boot.ptyBackend;
	const marker = `needle${Date.now().toString(36)}`;

	// WebKit stops drawing (animation frames, timers) in a window nobody can see:
	// another app in full screen, another desktop. Checks that wait for drawing
	// then run out of time; say so, so such a failure is not taken for a bug.
	// Only a window hidden altogether is noticed (document.hidden): one merely
	// covered by other windows can be throttled too without being reported.
	/** The window was hidden at some point during the current check. */
	let hiddenDuring = false;
	document.addEventListener("visibilitychange", () => {
		console.log(`[smoke] the window is now ${document.hidden ? "hidden (drawing is throttled)" : "visible"}`);
		hiddenDuring ||= document.hidden;
	});
	const check = async (name: string, run: () => Promise<string>) => {
		hiddenDuring = document.hidden;
		// Logged as it goes (the main process echoes the view's console), so a
		// run that never reports still shows which check it stopped in.
		console.log(`[smoke] ${name} ...`);
		const started = performance.now();
		try {
			checks.push({ name, ok: true, detail: await run() });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const detail = hiddenDuring ? `${message} (the window was hidden during this check, so drawing was throttled)` : message;
			checks.push({ name, ok: false, detail });
			// Also in the log: a run that overruns its time limit reports none of its results.
			console.log(`[smoke] ${name} FAILED: ${detail.slice(0, 300)}`);
		}
		// How long each took, so a run that overruns its time limit shows where the time went.
		console.log(`[smoke] ${name} took ${Math.round(performance.now() - started)} ms`);
	};
	const open = async (path: string) => {
		const opened = workspaces.openFile(first, path);
		await withTimeout(opened.loaded, 20_000, `load ${path}`);
		return opened.view;
	};
	const closeFront = () => layout.closeActive();

	await check("app-launch", async () => {
		// macOS asks before a command run in the terminal uses the microphone only when the
		// app says why in its Info.plist (scripts/mac-info-plist.mjs); without it the command is killed.
		if (boot.platform !== "darwin") return `view loaded, workspace=${boot.root.path}`;
		const { microphone, plist, dockIcon, icon } = await api.smokeInfoPlist();
		expect(microphone, `the app's Info.plist (${plist}) has no NSMicrophoneUsageDescription`);
		// The Dock shows Bun, not the bundle: verTerm asks for the bundle's icon at launch (src/bun/dock-icon.ts).
		// Whether AppKit then shows it is checked by eye only.
		expect(dockIcon, `the Dock icon was not asked for from ${icon}`);
		return `view loaded, workspace=${boot.root.path}; Info.plist says why the microphone is used; Dock icon asked for`;
	});

	await check("watchdog", async () => {
		// The heartbeat that lets the main process notice a frozen window (src/bun/watchdog.ts)
		// keeps the kind of each key, never the text typed.
		const key = (init: KeyboardEventInit) => describeKey(new KeyboardEvent("keydown", init));
		const kinds = [key({ key: "a", code: "KeyA" }), key({ key: "あ", code: "KeyA", isComposing: true }), key({ key: "A", code: "KeyA", shiftKey: true }), key({ key: "p", code: "KeyP", metaKey: true, shiftKey: true }), key({ key: "Enter", code: "Enter" })];
		expect(JSON.stringify(kinds) === JSON.stringify(["文字", "IME", "文字", "Shift+Cmd+P", "Enter"]), `keys were recorded as ${JSON.stringify(kinds)}`);
		const read = readBeat({ at: 1, visible: true, focused: true, front: "terminal", keys: [{ at: 1, key: "Enter", target: "TEXTAREA", typed: "secret" }], extra: "x" });
		expect(read && !JSON.stringify(read).includes("secret") && !JSON.stringify(read).includes("extra") && read.keys[0]?.key === "Enter", `a beat was read as ${JSON.stringify(read)}`);
		expect(readBeat({ at: "1" }) === null, "a malformed beat was taken");
		// The server takes a beat (whether it judges a freeze is not checked here).
		expect((await api.heartbeat({ at: Date.now(), visible: true, focused: true, front: "terminal", keys: [] })).ok, "the server did not take a heartbeat");
		return `keys kept by kind only (${kinds.join(", ")}); beats read strictly; the server takes them`;
	});

	await check("startup", async () => {
		const promptMs = Math.round(
			await withTimeout(terminal.whenReady, 30_000, "pty ready").then(() => performance.now()),
		);
		const script = performance.getEntriesByType("resource").find((entry) => entry.name.endsWith("/index.js")) as
			| PerformanceResourceTiming
			| undefined;
		const size = script?.decodedBodySize ? `${(script.decodedBodySize / 1e6).toFixed(1)} MB` : "?";
		// Generous ceiling: this guards against regressions, not jitter on CI.
		expect(uiReadyMs < 8000, `UI took ${uiReadyMs} ms to build`);
		return `UI ready in ${uiReadyMs} ms, first shell ready in ${promptMs} ms, bundle ${size}`;
	});

	/** The ink of a committed "あ" within its two cells (measured by "terminal", compared by "terminal-input"). */
	let committedGlyph: { left: number; top: number } | null = null;

	await check("terminal", async () => {
		backend = await withTimeout(terminal.whenReady, 30_000, "pty ready");
		// The marker only appears if the shell really evaluates the arithmetic,
		// so the echoed command line itself cannot satisfy the check.
		await sleep(500);
		terminal.send(`${isWindows ? 'echo "VERTERM_$(6*7)"' : "echo VERTERM_$((6*7))"}\r`);
		await until("shell output", () => terminal.output().includes("VERTERM_42"), 30_000);
		// scripts/smoke.mjs starts the app with Claude Code's session markers set,
		// as when it is run from inside Claude Code; the shell must not see them.
		terminal.send(
			isWindows
				? 'echo "MARKERS[$env:CLAUDE_CODE_CHILD_SESSION$env:CLAUDECODE]END"\r'
				: 'echo "MARKERS[${CLAUDE_CODE_CHILD_SESSION-}${CLAUDECODE-}]END"\r',
		);
		await until("marker check output", () => /MARKERS\[[^\]]*\]END\s*$/m.test(terminal.screenText()), 10_000);
		const markers = terminal.screenText().match(/^MARKERS\[([^\]]*)\]END/m)?.[1];
		expect(markers === "", `the shell inherited Claude Code's session markers (${markers})`);
		const canvas = terminal.el.querySelector("canvas");
		expect(canvas && canvas.width > 0, "terminal canvas was not created");
		// These patches fall back silently to ghostty-web's own behaviour if its
		// private fields change (an upgrade); only this check would notice.
		const hooked = terminal.hooked();
		expect(hooked.render && hooked.readsOnce && hooked.recolor && hooked.copy && hooked.wideGlyphs, `ghostty-web internals changed: ${JSON.stringify(hooked)}`);
		// A wide character is drawn centred in its two cells: its left margin
		// matches the glyph drawn centred on a scratch canvas with the same font.
		terminal.send("echo WIDE_あ_END\r");
		const glyphRow = () => terminal.screenText().split("\n").findLastIndex((line) => line.startsWith("WIDE_あ"));
		await until("wide character output", () => glyphRow() >= 0, 10_000);
		await sleep(300);
		const metrics = terminal.fontMetrics();
		expect(metrics, "terminal renderer has no font metrics");
		const ratio = canvas.width / canvas.getBoundingClientRect().width;
		const span = metrics.charWidth * 2;
		const cellX = Math.round(5 * metrics.charWidth * ratio);
		const areaWidth = Math.round(span * ratio);
		const areaHeight = Math.round(metrics.charHeight * ratio);
		const screen = canvas.getContext("2d")!;
		// The row is looked up again until the glyph is drawn there (the prompt that follows may scroll it).
		const measure = () => {
			const cellY = Math.round(glyphRow() * metrics.charHeight * ratio);
			const background = [...screen.getImageData(cellX, cellY, 1, 1).data];
			return inkBox(screen.getImageData(cellX, cellY, areaWidth, areaHeight).data, areaWidth, areaHeight, background);
		};
		// Showing the workspace repaints it at once, also while the window is hidden
		// or covered (then the terminal does not draw on its own).
		const drawn = await until("wide character drawn", () => {
			workspaces.switchTo(first);
			return measure();
		}, 5_000).catch(() => null);
		committedGlyph = drawn;
		const drawnLeft = drawn?.left ?? -1;
		await shot("terminal-japanese");
		// Draw the glyph centred and left-aligned on a scratch canvas with the
		// same font; the terminal's must be nearer the centred one.
		const referenceLeft = (centred: boolean) => {
			const scratch = document.createElement("canvas");
			scratch.width = areaWidth;
			scratch.height = areaHeight;
			const reference = scratch.getContext("2d")!;
			reference.scale(ratio, ratio);
			reference.fillStyle = "#000";
			reference.fillRect(0, 0, span, metrics.charHeight);
			reference.font = `${metrics.fontSize}px ${metrics.fontFamily}`;
			reference.fillStyle = "#fff";
			reference.fillText("あ", centred ? glyphX(reference, "あ", 0, span) : 0, metrics.charHeight * 0.8);
			return inkBox(reference.getImageData(0, 0, areaWidth, areaHeight).data, areaWidth, areaHeight, [0, 0, 0])?.left ?? -1;
		};
		const centredLeft = referenceLeft(true);
		const leftAlignedLeft = referenceLeft(false);
		expect(drawnLeft >= 0, `the wide character was not drawn (row ${glyphRow()}, screen ${JSON.stringify(terminal.screenText().split("\n").slice(0, 6))})`);
		// Where the glyph nearly fills its two cells (Windows' Japanese font), centred
		// and left-aligned differ by a pixel or less and cannot be told apart.
		const measurable = centredLeft - leftAlignedLeft >= 2;
		expect(
			!measurable || Math.abs(drawnLeft - centredLeft) < Math.abs(drawnLeft - leftAlignedLeft),
			`wide character is not centred in its two cells (left margin ${drawnLeft}px; centred ${centredLeft}px, left-aligned ${leftAlignedLeft}px)`,
		);
		const placement = `left margin ${drawnLeft}px; centred ${centredLeft}px, left-aligned ${leftAlignedLeft}px`;
		return `shell evaluated the command without Claude Code's session markers (backend=${backend}, canvas=${canvas.width}x${canvas.height}); ghostty-web patches in place; "あ" ${measurable ? `drawn centred in two cells (${placement})` : `fills its two cells, centring not measurable (${placement})`}`;
	});

	await check("terminal-render", async () => {
		// A frame reads the screen from the WASM side once, not once per row
		// (src/mainview/terminal-render.ts): a full screen of output, then a
		// repaint of the whole terminal, must each cost one read a frame.
		workspaces.switchTo(first);
		first.layout.revealView(terminal);
		const before = terminal.renderStats();
		expect(before, "the terminal has no renderer");
		terminal.send(isWindows ? "1..200 | ForEach-Object { \"render-line-$_\" }\r" : "for i in $(seq 1 200); do echo render-line-$i; done\r");
		await until("output drawn", () => terminal.screenText().includes("render-line-200"), 10_000);
		await sleep(600);
		const extra = workspaces.create(boot.root); // hides the terminal; showing it again repaints it whole
		workspaces.switchTo(first);
		workspaces.close(extra.workspace);
		await sleep(600);
		const after = terminal.renderStats()!;
		const frames = after.frames - before.frames;
		const reads = after.reads - before.reads;
		// Every read of the screen made while drawing is counted, whoever makes it:
		// without the patch, each frame would read it once per row it draws.
		expect(terminal.hooked().readsOnce, "the one-read patch is not in place (ghostty-web internals changed)");
		expect(frames > 0, "nothing was drawn");
		expect(reads > 0, `no screen read was counted over ${frames} frames (the count no longer sees the reads)`);
		expect(reads <= frames, `${reads} screen reads for ${frames} frames (more than one a frame)`);
		return `${frames} frames, ${reads} screen reads`;
	});

	await check("scrollback-lines", async () => {
		// The setting counts lines; ghostty-web takes bytes (see scrollbackBytes in
		// terminal.ts). Print more lines than the setting: a line well back must still be there.
		const setting = boot.config.terminal.scrollback;
		const printed = setting + 100;
		// historyText() reads at most MAX_SCROLLBACK_LINES (the restore cap), so look no further back.
		const back = Math.min(setting, MAX_SCROLLBACK_LINES) - 500;
		terminal.send(isWindows ? `1..${printed} | % { "sbl-$_" }\r` : `seq -f 'sbl-%g' 1 ${printed}\r`);
		await until("lines printed", () => terminal.historyText()?.includes(`sbl-${printed}`), 60_000);
		const kept = (terminal.historyText() ?? "").split("\n").map((line) => line.trim());
		const oldest = kept.find((line) => line.startsWith("sbl-"));
		const charWidth = terminal.fontMetrics()?.charWidth ?? 0;
		const columns = charWidth ? Math.floor(terminal.el.querySelector<HTMLElement>(".terminal-host")!.clientWidth / charWidth) : "?";
		expect(kept.includes(`sbl-${printed - back}`), `the line printed ${back} lines back is gone (setting ${setting}; about ${columns} columns, the setting holds up to 200; oldest kept ${oldest})`);
		return `${printed} lines printed with the setting at ${setting}: the one ${back} lines back is kept (oldest read ${oldest})`;
	});

	await check("resize-settle", async () => {
		// The helpers: a burst runs once at once and once at the end; a debounced
		// burst runs once, after it.
		// (Counted through a function: TypeScript would take the first check as fixing the value.)
		let throttled = 0;
		const throttleRuns = () => throttled;
		const limited = throttle(() => throttled++, 50);
		for (let i = 0; i < 10; i++) limited();
		expect(throttleRuns() === 1, `throttle ran ${throttleRuns()} times at once for a burst of 10 (expected 1)`);
		await sleep(120);
		expect(throttleRuns() === 2, `throttle ran ${throttleRuns()} times in all for a burst of 10 (expected 2: the last call must not be lost)`);
		let settled = 0;
		const later = debounce(() => settled++, 50);
		for (let i = 0; i < 10; i++) later();
		await sleep(120);
		expect(settled === 1, `debounce ran ${settled} times for a burst of 10 (expected 1)`);

		// The terminal, with the scrollback just filled: narrow it by one column
		// per frame, as a drag of the pane divider does.
		const host = terminal.el.querySelector<HTMLElement>(".terminal-host")!;
		const charWidth = terminal.fontMetrics()?.charWidth ?? 0;
		expect(charWidth > 0, "terminal has no measured cell width");
		const width = host.clientWidth;
		const steps = Math.min(20, Math.floor(width / charWidth) - 10);
		expect(steps >= 5, `terminal too narrow for the check (${width}px)`);
		const wanted = () => Math.max(2, Math.floor(host.clientWidth / charWidth));
		// Let a PTY size still pending from an earlier check go out first, so it
		// is not counted as this drag's.
		await sleep(250);
		const before = terminal.resizeStats();
		const started = performance.now();
		let failed = false;
		try {
			for (let i = 1; i <= steps; i++) {
				host.style.width = `${width - i * charWidth}px`;
				await sleep(16);
			}
			const dragged = performance.now() - started;
			await until("grid follows the last width", () => terminal.resizeStats().cols === wanted(), 5_000);
			await sleep(300);
			const after = terminal.resizeStats();
			const grid = after.grid - before.grid;
			const pty = after.pty - before.pty;
			// A slow machine (macOS on CI) cannot keep a step per frame: where two
			// grid resizes (the moments the PTY timer restarts) are more than
			// PTY_RESIZE_MS apart, the drag has paused and the PTY may rightly hear
			// the size of the pause.
			const times = after.gridTimes.filter((time) => time >= started);
			let pauses = 0;
			for (let i = 1; i < times.length; i++) if (times[i]! - times[i - 1]! > PTY_RESIZE_MS) pauses++;
			expect(grid >= 1 && grid < steps, `the grid was resized ${grid} times for ${steps} widths (expected fewer, and at least once)`);
			// And each size the PTY heard came after the grid had been still for
			// PTY_RESIZE_MS (timers fire no earlier than asked; 10% for rounding):
			// a debounce that told the PTY on every resize fails this on any machine.
			for (const told of after.ptyTimes.filter((time) => time >= started)) {
				const resized = times.filter((time) => time <= told).at(-1);
				const still = resized === undefined ? Infinity : told - resized;
				expect(still >= PTY_RESIZE_MS * 0.9, `the PTY was told a size ${Math.round(still)} ms after the grid last changed (expected at least ${PTY_RESIZE_MS} ms of stillness first)`);
			}
			expect(pty >= 1 && pty <= 1 + pauses, `the PTY was told ${pty} sizes for one drag with ${pauses} pauses over ${PTY_RESIZE_MS} ms (expected at most ${1 + pauses}: the last, and one per pause)`);
			// Verify narrowing reflow cursor repair on a fresh Ghostty instance (ghostty-web 0.4.0 bug).
			const iso = await Ghostty.load();
			const probe = iso.createTerminal(100, 15, {});
			try {
				probe.write("安全性を保ちながらビルドやテストを都度確認なしでテンポよく回せます。\r\n> https://github.com/knk1313/verterm/pull/110");
				resizeWithCursorRepair(probe as unknown as Parameters<typeof resizeWithCursorRepair>[0], 40, 15);
				probe.update();
				const cur = probe.getCursor();
				expect(cur.x === 5 && cur.y === 3, `narrow-reflow cursor landed at (${cur.x},${cur.y}), expected (5,3)`);
			} finally {
				probe.free();
			}
			return `throttle and debounce keep the last call; ${steps} widths in ${Math.round(dragged)} ms: grid resized ${grid} times, PTY told ${pty === 1 ? "once" : `${pty} times`} (${pauses} pauses over ${PTY_RESIZE_MS} ms; ${after.cols}x${after.rows})`;
		} catch (error) {
			failed = true;
			throw error;
		} finally {
			// Back to the pane's width, and let the PTY hear it before the next
			// check. A failure here is reported, unless the check already failed
			// (then that first failure is the one to see).
			host.style.width = "";
			const restoring = terminal.resizeStats();
			const changes = restoring.cols !== wanted();
			try {
				await until("grid back to the pane width", () => terminal.resizeStats().cols === wanted(), 5_000);
				if (changes) await until("the PTY told the restored size", () => terminal.resizeStats().pty > restoring.pty, 5_000);
			} catch (error) {
				if (!failed) throw error;
			}
		}
	});

	await check("terminal-input", async () => {
		const host = terminal.el.querySelector<HTMLElement>(".terminal-host")!;
		const canvas = host.querySelector("canvas")!;
		const input = terminal.inputElement();
		expect(input, "terminal has no input element");
		expect(!host.hasAttribute("contenteditable"), "terminal host is still contenteditable");

		// A long listing, then try to scroll the element every way a user could.
		terminal.send(`${isWindows ? "1..150 | % { \"line-$_\" }" : "seq -f 'line-%g' 1 150"}\r`);
		await until("long output", () => terminal.output().includes("line-150"), 15_000);
		host.dispatchEvent(new WheelEvent("wheel", { deltaY: -400, deltaX: 80, bubbles: true }));
		host.scrollLeft = 60;
		host.scrollTop = 40;
		await sleep(200);
		const drift = Math.abs(canvas.getBoundingClientRect().left - host.getBoundingClientRect().left);
		expect(
			host.scrollLeft === 0 && host.scrollTop === 0 && drift < 1,
			`terminal scrolled as an element (left=${host.scrollLeft}, top=${host.scrollTop}, canvas drift=${drift}px)`,
		);

		// IME: the composition box must sit on the cursor, not at the corner,
		// and the committed text must reach the shell.
		terminal.focus?.();
		terminal.send("echo  ime=");
		// The cursor is where the composition goes: wait until the shell has echoed the text, not a fixed time.
		await until("the shell echoed the text before the composition", () => terminal.screenText().includes("echo  ime="), TERMINAL_WAIT_MS);
		await sleep(100);
		input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
		const box = input.getBoundingClientRect();
		const origin = host.getBoundingClientRect();
		// A composition at the cursor draws its glyphs where the committed text
		// will be: "あ" has its ink at the same place in its two cells.
		input.value = "あいう";
		input.setSelectionRange(input.value.length, input.value.length);
		input.dispatchEvent(new CompositionEvent("compositionupdate", { data: input.value, bubbles: true }));
		await sleep(50);
		await shot("ime-composition");
		// Taking a shot may bring the window forward, and WebKit then ends the composition
		// (compositionend) by itself: the keyboard goes back to the terminal and, if it
		// ended, the same composition starts again. What is checked is how it is drawn.
		let restarted = 0;
		const keepComposing = async (text: string) => {
			terminal.focus?.();
			const box = host.querySelector<HTMLElement>(".terminal-ime-composition");
			if (box && getComputedStyle(box).display !== "block") {
				restarted++;
				// Ending it emptied the input: put the text back, with the caret at its end.
				await sleep(20);
				input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
				input.value = text;
				input.setSelectionRange(text.length, text.length);
				input.dispatchEvent(new CompositionEvent("compositionupdate", { data: text, bubbles: true }));
				await sleep(50);
			}
		};
		await keepComposing("あいう");
		const composed = host.querySelector<HTMLCanvasElement>(".terminal-ime-composition canvas");
		const glyphMetrics = terminal.fontMetrics();
		if (composed && glyphMetrics && committedGlyph) {
			// The canvas spans the terminal's width; "あ" starts at the cursor cell.
			const drawnAt = composed.getBoundingClientRect();
			const scale = composed.width / drawnAt.width;
			const x = Math.round((box.left - drawnAt.left) * scale);
			const y = Math.round((box.top - drawnAt.top) * scale);
			const width = Math.round(glyphMetrics.charWidth * 2 * scale);
			// Leave out the underline along the bottom.
			const height = Math.round(glyphMetrics.charHeight * scale) - Math.ceil(3 * scale);
			const pixels = composed.getContext("2d")!;
			const ink = inkBox(pixels.getImageData(x, y, width, height).data, width, height, [...pixels.getImageData(x, y, 1, 1).data]);
			expect(
				ink && Math.abs(ink.left - committedGlyph.left) <= 1 && Math.abs(ink.top - committedGlyph.top) <= 1,
				`composed "あ" is not where the committed one is drawn (composed ${JSON.stringify(ink)}, committed ${JSON.stringify(committedGlyph)})`,
			);
		} else expect(false, "no composition canvas or committed glyph to compare");
		const metrics = terminal.fontMetrics();
		expect(metrics, "terminal renderer has no font metrics");
		const composition = host.querySelector<HTMLElement>(".terminal-ime-composition");
		const inputStyle = getComputedStyle(input);
		// Computed styles quote family names and add spaces after commas; compare the names alone.
		const family = (value: string) => value.split(",").map((name) => name.trim().replace(/^["']|["']$/g, "")).join(",");
		expect(
			family(inputStyle.fontFamily) === family(metrics.fontFamily) &&
				inputStyle.fontSize === `${metrics.fontSize}px` &&
				inputStyle.lineHeight === `${metrics.charHeight}px`,
			`IME input does not match the terminal font metrics (${inputStyle.fontFamily} / ${metrics.fontFamily}, ${inputStyle.fontSize}, line ${inputStyle.lineHeight} vs ${metrics.charHeight}px)`,
		);
		// A composition longer than the rest of the row wraps at the right edge
		// onto the next row, as the committed text will, so all of it stays
		// visible. It is drawn like committed text: on a canvas, on the cell grid.
		const drawn = composition?.querySelector("canvas");
		expect(composition && drawn && getComputedStyle(composition).display === "block" && composition.children.length === 1, "composition is not drawn on a canvas");
		const cols = Math.round(drawn!.getBoundingClientRect().width / metrics.charWidth);
		const startCol = Math.round((box.left - drawn!.getBoundingClientRect().left) / metrics.charWidth);
		const frame = host.getBoundingClientRect();
		const cursorRow = Math.round((box.top - frame.top) / metrics.charHeight);
		const terminalRows = Math.round(frame.height / metrics.charHeight);
		// Long enough to wrap, and to need more rows than are left below the
		// cursor (the prompt is near the bottom after the listing above, but not
		// always on the very last row), so it has to be lifted.
		const rowsWanted = Math.max(2, terminalRows - cursorRow + 1);
		const long = `${"あ".repeat(Math.ceil(((rowsWanted - 1) * cols + (cols - startCol)) / 2) + 2)}「A」`;
		input.value = long;
		input.setSelectionRange(input.value.length, input.value.length);
		input.dispatchEvent(new CompositionEvent("compositionupdate", { data: long, bubbles: true }));
		await sleep(50);
		await shot("ime-composition-right-edge");
		await keepComposing(long);
		// The wrapping rule itself, with fixed answers: a wide character that
		// does not fit in the last column starts the next row, and a caret past
		// the last column goes to the start of the next row.
		const placedAt = (text: string, start: number, columns: number) =>
			layoutComposition(text, start, columns).placed.map(({ row, col }) => `${row}:${col}`).join(" ");
		expect(placedAt("あ「A」さ", 7, 10) === "0:7 1:0 1:2 1:3 1:5", `wide characters do not wrap as committed text (${placedAt("あ「A」さ", 7, 10)})`);
		expect(placedAt("ああ", 9, 10) === "1:0 1:2", `a wide character in the last column did not move to the next row (${placedAt("ああ", 9, 10)})`);
		const caretAtEdge = layoutComposition("abc", 7, 10);
		expect(caretAtEdge.row === 1 && caretAtEdge.col === 0, `a caret past the last column is not at the next row (${caretAtEdge.row}:${caretAtEdge.col})`);
		const laid = layoutComposition(long, startCol, cols);
		const rows = Math.max(laid.row, laid.placed.at(-1)!.row) + 1;
		const drawnBox = drawn!.getBoundingClientRect();
		expect(
			rows >= 2 &&
				Math.abs(drawnBox.height - rows * metrics.charHeight) < 0.5 &&
				drawnBox.left >= frame.left - 1 &&
				drawnBox.right <= frame.right + 1 &&
				drawnBox.bottom <= frame.bottom + 1,
			`long composition is not wrapped within the terminal (${rows} rows expected; box ${Math.round(drawnBox.left - frame.left)},${Math.round(drawnBox.top - frame.top)} ${Math.round(drawnBox.width)}x${Math.round(drawnBox.height)} in ${Math.round(frame.width)}x${Math.round(frame.height)})`,
		);
		// On the bottom rows, the box is lifted above the cursor row (it already
		// has to stay inside the terminal, checked above).
		expect(
			cursorRow + rows > terminalRows && drawnBox.top < box.top - 1,
			`composition near the bottom was not lifted (cursor row ${cursorRow}, ${rows} rows, ${terminalRows} terminal rows)`,
		);
		// The last character is drawn (has ink) in its cell on the last row.
		const scale = drawn!.width / drawnBox.width;
		const pixels = drawn!.getContext("2d")!;
		const last = laid.placed.at(-1)!;
		const cellAt = (col: number, row: number, span: number) => ({
			x: Math.round(col * metrics.charWidth * scale),
			y: Math.round(row * metrics.charHeight * scale),
			width: Math.round(span * metrics.charWidth * scale),
			height: Math.round(metrics.charHeight * scale) - Math.ceil(3 * scale),
		});
		const end = cellAt(last.col, last.row, last.span);
		const lastInk = inkBox(pixels.getImageData(end.x, end.y, end.width, end.height).data, end.width, end.height, [...pixels.getImageData(end.x, end.y, 1, 1).data]);
		expect(lastInk, `the last composed character (row ${last.row}, column ${last.col}) has no ink`);
		// The candidate window follows the (transparent) input to the caret cell.
		const caret = input.getBoundingClientRect();
		expect(
			Math.abs(caret.left - (drawnBox.left + laid.col * metrics.charWidth)) < 1 && Math.abs(caret.top - (drawnBox.top + laid.row * metrics.charHeight)) < 1,
			`IME input is not on the caret cell (row ${laid.row}, column ${laid.col})`,
		);
		// With the caret in the middle (moving between clauses), the input follows it.
		input.setSelectionRange(1, 1);
		input.dispatchEvent(new CompositionEvent("compositionupdate", { data: long, bubbles: true }));
		await sleep(50);
		const midCaret = layoutComposition(long.slice(0, 1), startCol, cols);
		const mid = input.getBoundingClientRect();
		const midBox = drawn!.getBoundingClientRect();
		expect(
			Math.abs(mid.left - (midBox.left + midCaret.col * metrics.charWidth)) < 1 && Math.abs(mid.top - (midBox.top + midCaret.row * metrics.charHeight)) < 1,
			`IME input did not follow a caret in the middle (row ${midCaret.row}, column ${midCaret.col})`,
		);
		// Its own text is scrolled so that caret is inside its one cell.
		const measure = document.createElement("canvas").getContext("2d")!;
		measure.font = `${metrics.fontSize}px ${metrics.fontFamily}`;
		const scrolledTo = Math.min(measure.measureText(long.slice(0, 1)).width, input.scrollWidth - input.clientWidth);
		expect(Math.abs(input.scrollLeft - scrolledTo) <= 1, `IME input is not scrolled to its caret (${input.scrollLeft}, expected ${Math.round(scrolledTo)})`);
		input.setSelectionRange(long.length, long.length);
		input.dispatchEvent(new CompositionEvent("compositionupdate", { data: long, bubbles: true }));
		await sleep(50);
		// One underline in the theme accent along the bottom, an opaque background
		// (hiding WebKit's own marked-text underline), and no caret line.
		const probe = document.createElement("span");
		probe.style.color = "var(--accent)";
		document.body.append(probe);
		const accent = getComputedStyle(probe).color.match(/\d+/g)!.slice(0, 3).map(Number);
		probe.remove();
		const firstCell = cellAt(laid.placed[0]!.col, laid.placed[0]!.row, laid.placed[0]!.span);
		const under = [...pixels.getImageData(firstCell.x + Math.floor(firstCell.width / 2), Math.round((laid.placed[0]!.row + 1) * metrics.charHeight * scale) - 1, 1, 1).data];
		const corner = [...pixels.getImageData(firstCell.x, firstCell.y, 1, 1).data];
		expect(
			under.slice(0, 3).every((value, index) => Math.abs(value - accent[index]!) <= 2) && corner[3] === 255,
			`composition underline is not the theme accent or the background is not opaque (underline ${under}, accent ${accent}, corner ${corner})`,
		);
		const visible = getComputedStyle(input).opacity === "1";
		const loose = [...host.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).length;
		input.dispatchEvent(new CompositionEvent("compositionend", { data: "日本語", bubbles: true }));
		// A WebView may follow compositionend with an "insertText" for the same
		// text in the same task; ghostty-web has already sent it, so it must not
		// be typed a second time.
		input.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "日本語", bubbles: true }));
		// Wait before Enter, so a duplicate sent after the composition is over
		// still lands on this command line, where the check below sees it.
		await sleep(300);
		terminal.send("\r");
		await until("committed text reaches the shell", () => terminal.output().includes("ime=日本語"), TERMINAL_WAIT_MS);
		expect(!terminal.output().includes("ime=日本語日本語"), "committed text was typed twice");
		expect(visible, "composition box is not visible while composing");
		const at = `+${Math.round(box.left - origin.left)}, +${Math.round(box.top - origin.top)}px`;
		expect(box.left - origin.left > 20 && box.top - origin.top > 20, `composition box is at the corner (${at})`);
		expect(loose === 0, "composition text leaked into the terminal element");
		await sleep(50);
		expect(input.value === "" && getComputedStyle(input).opacity === "0", "composition box was not reset");

		// Typing on after a conversion: the IME commits and begins the next composition at
		// once, before the first has been tidied away. That tidy-up must leave the new one alone.
		terminal.send("echo  two=");
		await until("the shell echoed the text before the two compositions", () => terminal.screenText().includes("echo  two="), TERMINAL_WAIT_MS);
		input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
		input.value = "次";
		input.dispatchEvent(new CompositionEvent("compositionupdate", { data: "次", bubbles: true }));
		input.dispatchEvent(new CompositionEvent("compositionend", { data: "次", bubbles: true }));
		input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
		input.value = "次へ"; // the committed text is still in the input, as a WebView leaves it
		input.setSelectionRange(2, 2);
		input.dispatchEvent(new CompositionEvent("compositionupdate", { data: "へ", bubbles: true }));
		input.dispatchEvent(new InputEvent("input", { inputType: "insertCompositionText", data: "へ", isComposing: true, bubbles: true }));
		await sleep(50);
		const shownBox = host.querySelector<HTMLElement>(".terminal-ime-composition");
		const typedOn: string = input.value; // a copy: comparing input.value itself would narrow its type for the checks below
		expect(
			typedOn === "次へ" && getComputedStyle(input).opacity === "1" && shownBox && getComputedStyle(shownBox).display !== "none",
			`a composition begun right after another ended was emptied or hidden (input "${input.value}", opacity ${getComputedStyle(input).opacity})`,
		);
		input.dispatchEvent(new CompositionEvent("compositionend", { data: "へ", bubbles: true }));
		await sleep(50);
		const afterSecond: string = terminal.inputElement()?.value ?? "?";
		expect(afterSecond === "" && getComputedStyle(input).opacity === "0", "the input was not reset after the second composition");
		// Each commit once, and nothing else: the line the shell ran is exactly "two=次へ".
		terminal.send("; echo end-''two\r"); // quoted apart, so the typed line's own echo does not hold the word
		await until("the line with both commits ran", () => terminal.output().includes("end-two\r\n") || terminal.output().includes("end-two\n"), TERMINAL_WAIT_MS);
		const ran = /^two=(.*)$/m.exec(terminal.output().replaceAll("\r", ""))?.[1];
		expect(ran === "次へ", `two compositions in a row reached the shell as "${ran}" (expected 次へ)`);

		// A composition that ends by itself while left alone (#89: WebKit
		// cancels it, and the text vanishes) is reported, without its text.
		const endings = terminal.compositionEndings().length;
		input.dispatchEvent(new CompositionEvent("compositionstart", { data: "", bubbles: true }));
		input.dispatchEvent(new CompositionEvent("compositionupdate", { data: "あい", bubbles: true }));
		// Longer than a key or click may be before a composition the user ended.
		await sleep(1100);
		input.dispatchEvent(new CompositionEvent("compositionend", { data: "", bubbles: true }));
		// It is reported a little after compositionend (KEY_AFTER_END_MS).
		await sleep(400);
		// Only this composition: an earlier one may be reported late (KEY_AFTER_END_MS).
		const dropped = terminal.compositionEndings().slice(endings).filter((ending) => ending.kind === "dropped");
		expect(
			dropped.length === 1 && dropped[0]!.kind === "dropped" && dropped[0]!.length === 2 && dropped[0]!.idleMs >= 1000 && !JSON.stringify(dropped[0]).includes("あ"),
			`a composition that ended by itself was not reported as dropped (${JSON.stringify(dropped)})`,
		);
		expect(input.value === "" && getComputedStyle(input).opacity === "0", "composition box was not reset after a dropped composition");
		// The report reaches the log as one line of counts and times (the request
		// in terminal.ts ignores failures, so check the route itself).
		const reported = await api.reportComposition({ ...dropped[0]!, sinceInputMs: null, recent: ["window-blur 80s", "bad entry"] });
		expect(
			/^\[ime\] composition dropped without a key: 2 chars, idle \d+s, last key\/click none yet,/.test(reported.line) && reported.line.endsWith("recent: window-blur 80s") && !reported.line.includes("bad"),
			`the composition report was not written as expected (${reported.line})`,
		);

		// Text an IME inserts without composing it (a full-width space; its
		// keydown is the IME's keyCode 229) arrives only as an "input" event.
		// Quoted: PowerShell, like the IME, counts U+3000 as a space between arguments.
		terminal.send('echo "zen=');
		await sleep(200);
		input.value = "\u3000";
		input.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "\u3000", bubbles: true }));
		terminal.send('x"\r');
		await until("a full-width space typed without composing reaches the shell", () => terminal.output().includes("zen=\u3000x"), TERMINAL_WAIT_MS);
		expect(input.value === "", "directly inserted text was left in the input");

		// Shift+Enter sends ESC CR (a new line in Claude Code), not a bare CR.
		// `cat -v` shows the ESC as "^[". Not on Windows (see terminal.ts).
		let shiftEnter = "skipped on Windows";
		if (!isWindows) {
			terminal.send("cat -v\r");
			await sleep(400);
			terminal.send("shift-enter=");
			input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", shiftKey: true, bubbles: true, cancelable: true }));
			await until("Shift+Enter reaches the shell as ESC CR", () => terminal.output().includes("shift-enter=^["), TERMINAL_WAIT_MS);
			terminal.send("\x03");
			shiftEnter = "Shift+Enter sends ESC CR";
		}
		// The application menu's keys (Cmd+Q quits) are left uncancelled for the menu,
		// not taken by the terminal. macOS only: the menu keys use Cmd there.
		if (isMac) {
			for (const code of ["KeyQ", "KeyH", "KeyM"]) {
				const menuKey = new KeyboardEvent("keydown", { key: code.slice(3).toLowerCase(), code, metaKey: true, bubbles: true, cancelable: true });
				input.dispatchEvent(menuKey);
				expect(!menuKey.defaultPrevented, `the terminal cancelled Cmd+${code.slice(3)}, so the menu never gets it`);
			}
			shiftEnter += "; Cmd+Q, Cmd+H and Cmd+M are left to the menu";
		}

		// Copy takes the text selected on the canvas (without the padding cell
		// after each full-width character); paste types into the shell.
		// Select by dragging across the visible screen, as a user would (there is
		// scrollback above it, which is where selection coordinates can go wrong).
		const area = canvas.getBoundingClientRect();
		const mouse = (type: string, x: number, y: number) =>
			new MouseEvent(type, { clientX: x, clientY: y, button: 0, buttons: type === "mouseup" ? 0 : 1, bubbles: true, cancelable: true });
		// Count the fallback's copies (execCommand) during the drag, to know which way the copy went.
		const execCommand = document.execCommand.bind(document);
		let fallbackCopies = 0;
		document.execCommand = (command: string, ...rest: [boolean?, string?]) => {
			if (command === "copy") fallbackCopies++;
			return execCommand(command, ...rest);
		};
		canvas.dispatchEvent(mouse("mousedown", area.left + 2, area.top + 2));
		canvas.dispatchEvent(mouse("mousemove", area.left + area.width / 2, area.top + area.height / 2));
		canvas.dispatchEvent(mouse("mousemove", area.right - 4, area.bottom - 4));
		document.dispatchEvent(mouse("mouseup", area.right - 4, area.bottom - 4));
		await sleep(100);
		document.execCommand = execCommand;
		// Finishing the selection copies it (copy-on-select). Synthetic mouse events
		// are not a user gesture, so WebKit's Clipboard API refuses and the fallback
		// runs: it must leave the IME input in the terminal, empty, and (macOS) focused.
		// WebView2 (Windows) may take the copy through the Clipboard API, and where
		// the keyboard is after synthetic mouse events differs there: not checked.
		// The keyboard is checked only while the window has it (someone using another app meanwhile takes it).
		expect(
			getComputedStyle(input).position !== "fixed" && input.value === "" && (isWindows || !document.hasFocus() || document.activeElement === input),
			`copying the selection moved the IME input (position ${getComputedStyle(input).position}, ${input.value.length} chars in it, focused ${document.activeElement === input})`,
		);
		// Which way the copy went depends on whether WebKit counts the synthetic events as a
		// gesture (it varies between runs): reported, not required.
		const copyPath = fallbackCopies > 0 ? "copied through the fallback" : "copied through the Clipboard API";
		const copy = new ClipboardEvent("copy", { clipboardData: new DataTransfer(), bubbles: true, cancelable: true });
		input.dispatchEvent(copy);
		const copied = copy.clipboardData?.getData("text/plain") ?? "";
		expect(
			copied.includes("ime=日本語") && copy.defaultPrevented,
			`copy gave ${copied.length} chars (handled=${copy.defaultPrevented}): ${JSON.stringify(copied.slice(-120))}`,
		);
		// A plain click on text is no selection: it must not copy the character under it over what
		// is on the clipboard (a screenshot taken to be pasted here). A drag still copies.
		const clipboardWrites = async (act: () => void) => {
			const writeText = navigator.clipboard.writeText;
			const exec = document.execCommand;
			let writes = 0;
			navigator.clipboard.writeText = async () => void writes++;
			document.execCommand = (command: string, ...rest: [boolean?, string?]) => (command === "copy" && writes++, exec.call(document, command, ...rest));
			try {
				act();
				await sleep(100);
			} finally {
				navigator.clipboard.writeText = writeText;
				document.execCommand = exec;
			}
			return writes;
		};
		const clicked = await clipboardWrites(() => {
			canvas.dispatchEvent(mouse("mousedown", area.left + 2, area.top + 2));
			document.dispatchEvent(mouse("mouseup", area.left + 2, area.top + 2));
		});
		const dragged = await clipboardWrites(() => {
			canvas.dispatchEvent(mouse("mousedown", area.left + 2, area.top + 2));
			canvas.dispatchEvent(mouse("mousemove", area.right - 4, area.top + 2));
			document.dispatchEvent(mouse("mouseup", area.right - 4, area.top + 2));
		});
		expect(clicked === 0 && dragged > 0, `a click copied ${clicked} times and a drag ${dragged} times (a click must not, a drag must)`);
		// A synthetic keydown cannot invoke the OS/WebView paste command. In
		// particular, Shift+V on Linux could be inserted into the next shell command.
		const clipboard = new DataTransfer();
		if (isWindows) {
			// The raw-mode byte check below uses POSIX stty/dd/od, which are not
			// available in the Windows shell used by this smoke test.
			clipboard.setData("text/plain", 'echo "paste=$(40+2)"');
			input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: clipboard, bubbles: true, cancelable: true }));
			terminal.send("\r");
			await until("pasted command runs", () => terminal.output().includes("paste=42"), TERMINAL_WAIT_MS);
		} else {
			// Each check runs a reader in raw mode that prints the bytes it gets as hex,
			// between VERTERM_<tag>_RESULT_ and _END, then sends the input under test.
			// The reader blocks until its bytes arrive (`min 1 time 0`), with no timer:
			// on the macOS runner, a `min 0 time 150` and later `time 250` read sometimes
			// ended with nothing at once (the result was empty, and the input then reached
			// the prompt), long before its time was up. dd's own report (records, seconds,
			// or an error) is printed after the result, so a failure shows how the read ended.
			// If the input never comes, the check sends filler to end the read, so the
			// shell is not left in raw mode for the checks after this one.
			const hex = (text: string) => [...new TextEncoder().encode(text)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
			const rawRead = async (tag: string, what: string, sent: string, bracketed: boolean, act: () => void) => {
				const count = new TextEncoder().encode(sent).length;
				const id = Date.now().toString(36);
				const ready = `VERTERM_${tag}_READY_${id}`;
				const done = `VERTERM_${tag}_DONE_${id}`;
				const result = `VERTERM_${tag}_RESULT_`;
				const report = `"\${TMPDIR:-/tmp}/verterm-smoke-dd-${id}.txt"`;
				const paste = (mode: "h" | "l") => (bracketed ? `printf '\\033[?2004${mode}'; ` : "");
				terminal.send(
					`stty raw -echo min 1 time 0; ${paste("h")}printf '${ready}\\r\\n'; printf '${result}'; dd bs=1 count=${count} 2>${report} | od -An -v -tx1 | tr -d ' \\n'; printf '_END\\r\\n'; stty sane; ${paste("l")}printf 'dd: '; tr '\\n' ' ' <${report}; rm -f ${report}; printf '\\r\\n${done}\\r\\n'\r`,
				);
				// The marker is printed after `stty sane`, where "\n" comes out as "\r\n",
				// so only its leading CR is matched (the echoed command has a backslash there).
				const restored = () => terminal.output().includes(`${done}\r`);
				try {
					// Inside the try: a reader that starts after this wait gave up is ended below too.
					await until(`raw ${what} reader`, () => terminal.output().includes(`${ready}\r\n`), TERMINAL_WAIT_MS);
					act();
					await until(`${what} reaches the PTY`, () => terminal.output().replace(/\s/g, "").includes(`${result}${hex(sent)}_END`), TERMINAL_WAIT_MS);
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					const screen = JSON.stringify(terminal.screenText().trim().split("\n").slice(-6));
					// End the read if it is still waiting, then clear whatever reached the prompt.
					if (!restored()) terminal.send("x".repeat(count));
					await until("the reader ended after the failure", restored, TERMINAL_WAIT_MS).catch(() => {});
					terminal.send("\x15");
					throw new Error(`${message}; the terminal showed: ${screen}; output ends ${JSON.stringify(terminal.output().slice(-400))}`);
				}
				await until(`terminal restored after the ${what} check`, restored, TERMINAL_WAIT_MS);
			};

			const pasted = "verterm-paste";
			await rawRead("BRACKET", "bracketed paste", `\x1b[200~${pasted}\x1b[201~`, true, () => {
				clipboard.setData("text/plain", pasted);
				const paste = new ClipboardEvent("paste", { clipboardData: clipboard, bubbles: true, cancelable: true });
				input.dispatchEvent(paste);
				expect(paste.defaultPrevented, "paste was not handled through Terminal.paste");
			});

			// Pasted text that tries to end the bracketed paste itself (ESC[201~, then
			// a line break) or to start a sequence with a C1 CSI arrives without its
			// ESC and C1 bytes, inside one bracketed paste; line breaks and tabs stay.
			await rawRead("ESCAPE", "sanitized bracketed paste", "\x1b[200~verterm[201~echo x\n2Jend\t.\x1b[201~", true, () => {
				clipboard.setData("text/plain", "verterm\x1b[201~echo x\n\u009b2Jend\t.");
				const paste = new ClipboardEvent("paste", { clipboardData: clipboard, bubbles: true, cancelable: true });
				input.dispatchEvent(paste);
				expect(paste.defaultPrevented, "a paste with control characters was not handled through Terminal.paste");
			});

			// Pasted text of nothing but ESC and C1 controls sends nothing, not an empty
			// bracketed paste: the reader gets only the paste that follows it.
			await rawRead("CONTROLONLY", "paste after a control-only paste", "\x1b[200~after\x1b[201~", true, () => {
				clipboard.setData("text/plain", "\x1b\x1b\u009b");
				const controlOnly = new ClipboardEvent("paste", { clipboardData: clipboard, bubbles: true, cancelable: true });
				input.dispatchEvent(controlOnly);
				expect(controlOnly.defaultPrevented, "a paste of only control characters was left to ghostty-web");
				clipboard.setData("text/plain", "after");
				const next = new ClipboardEvent("paste", { clipboardData: clipboard, bubbles: true, cancelable: true });
				input.dispatchEvent(next);
				expect(next.defaultPrevented, "paste was not handled through Terminal.paste");
			});

			// A screenshot on the clipboard has no text: the program gets an empty
			// bracketed paste, Claude Code's cue to read the image itself.
			await rawRead("IMAGE", "empty bracketed paste", "\x1b[200~\x1b[201~", true, () => {
				const image = new DataTransfer();
				image.items.add(new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "screenshot.png", { type: "image/png" }));
				const imagePaste = new ClipboardEvent("paste", { clipboardData: image, bubbles: true, cancelable: true });
				input.dispatchEvent(imagePaste);
				expect(imagePaste.defaultPrevented, "a paste without text was not handled");
			});
			if (isMac) {
				await rawRead("CTRL", "Ctrl+V", "\x16", false, () => {
					const ctrlV = new KeyboardEvent("keydown", {
						key: "v",
						code: "KeyV",
						ctrlKey: true,
						bubbles: true,
						cancelable: true,
					});
					input.dispatchEvent(ctrlV);
					expect(ctrlV.defaultPrevented, "macOS Ctrl+V was not forwarded to the running application");
				});
			}
		}
		return `no element scrolling after 150 lines; IME box at cursor (${at})${restarted ? ` (composition restarted ${restarted}x after a shot)` : ""}, composition is drawn on the cell grid where the committed text goes, with an accent underline and no caret, and scrolls at the right edge; "日本語" reached the shell; copy (${copied.length} chars; on select ${copyPath}), paste event handled; bracketed paste reaches PTY on POSIX (ESC and C1 removed from the pasted text, nothing sent when nothing is left), and a paste without text (a screenshot) as an empty one; ${shiftEnter}`;
	});

	await check("modifier-keys", async () => {
		// The table (issue #80): what each key sends, on every platform.
		const press = (code: string, key: string, mods: Partial<Pick<KeyboardEvent, "shiftKey" | "ctrlKey" | "altKey" | "metaKey">> = {}) =>
			new KeyboardEvent("keydown", { code, key, bubbles: true, cancelable: true, ...mods });
		// WebKit sends the IME's keys with keyCode 229 and isComposing false
		// (for example the Enter that commits); the init dictionary cannot set keyCode.
		const imeKey = (code: string) => {
			const event = press(code, code, { shiftKey: true });
			Object.defineProperty(event, "keyCode", { value: 229 });
			return event;
		};
		const mac = { isMac: true, isWindows: false, optionAsAlt: false };
		const linux = { isMac: false, isWindows: false, optionAsAlt: false };
		const other = { isMac: false, isWindows: true, optionAsAlt: false };
		const table: [string, KeyboardEvent, typeof mac, string | null][] = [
			["Shift+Tab", press("Tab", "Tab", { shiftKey: true }), other, "\x1b[Z"],
			["Shift+F2", press("F2", "F2", { shiftKey: true }), other, "\x1b[1;2Q"],
			["Shift+F5", press("F5", "F5", { shiftKey: true }), other, "\x1b[15;2~"],
			["Shift+Home", press("Home", "Home", { shiftKey: true }), other, "\x1b[1;2H"],
			["Shift+End", press("End", "End", { shiftKey: true }), other, "\x1b[1;2F"],
			["Ctrl+Shift+A", press("KeyA", "A", { ctrlKey: true, shiftKey: true }), mac, "\x1b[97;6u"],
			["Ctrl+Shift+A on Linux", press("KeyA", "A", { ctrlKey: true, shiftKey: true }), linux, "\x1b[97;6u"],
			["Ctrl+Shift+A on Windows (CSI u not sent)", press("KeyA", "A", { ctrlKey: true, shiftKey: true }), other, null],
			["Ctrl+Shift+Q on AZERTY (the layout's letter)", press("KeyA", "Q", { ctrlKey: true, shiftKey: true }), mac, "\x1b[113;6u"],
			["Ctrl+Shift+V on Linux (paste)", press("KeyV", "V", { ctrlKey: true, shiftKey: true }), linux, null],
			["Ctrl+A (ghostty-web)", press("KeyA", "a", { ctrlKey: true }), mac, null],
			["Ctrl+Option+A", press("KeyA", "a", { ctrlKey: true, altKey: true }), mac, "\x1b\x01"],
			["Option+A", press("KeyA", "\u00e5", { altKey: true }), mac, "\u00e5"],
			["Option+E (dead key)", press("KeyE", "Dead", { altKey: true }), mac, null],
			["Option+B as Alt", press("KeyB", "\u222b", { altKey: true }), { ...mac, optionAsAlt: true }, "\x1bb"],
			["Option+. as Alt", press("Period", "\u2265", { altKey: true }), { ...mac, optionAsAlt: true }, "\x1b."],
			["Option+\u00a5 as Alt (JIS backslash)", press("IntlYen", "\\", { altKey: true }), { ...mac, optionAsAlt: true }, "\\"],
			["Option+Shift+1 as Alt (its character)", press("Digit1", "\u2044", { altKey: true, shiftKey: true }), { ...mac, optionAsAlt: true }, "\u2044"],
			["Alt+B outside macOS (ghostty-web)", press("KeyB", "b", { altKey: true }), other, null],
			["Shift+Enter", press("Enter", "Enter", { shiftKey: true }), mac, "\x1b\r"],
			["Shift+Enter on Windows", press("Enter", "Enter", { shiftKey: true }), other, null],
			["Shift+Enter while the IME converts", new KeyboardEvent("keydown", { code: "Enter", key: "Process", shiftKey: true, isComposing: true }), mac, null],
			["Shift+Tab while the IME converts", new KeyboardEvent("keydown", { code: "Tab", key: "Process", shiftKey: true, isComposing: true }), linux, null],
			["Shift+Enter with keyCode 229 (the IME's)", imeKey("Enter"), mac, null],
			["Shift+Tab with keyCode 229 (the IME's)", imeKey("Tab"), linux, null],
			["Shift+Enter on the keypad", press("NumpadEnter", "Enter", { shiftKey: true }), mac, "\x1b\r"],
		];
		for (const [name, event, options, wanted] of table) {
			const got = terminalKey(event, options);
			expect(got === wanted, `${name} gives ${JSON.stringify(got)}, not ${JSON.stringify(wanted)}`);
		}
		const input = terminal.inputElement();
		expect(input, "terminal has no input element");
		terminal.focus?.();
		const send = (event: KeyboardEvent) => {
			input!.dispatchEvent(event);
			return event;
		};
		if (isWindows) {
			// ConPTY turns the sequences into key events: PowerShell reads them as keys.
			// The keys are sent once the command prints "kready42", not after a fixed
			// time: once it runs, PSReadLine has given up the keyboard and the keys wait
			// for ReadKey. With a fixed 800 ms, ReadKey once waited for keys until the
			// timeout (once in about 80 Windows runs); a guess, not confirmed: the prompt
			// was late and PSReadLine, still reading the command line, took the keys.
			// The computed numbers keep the echoed command line from matching.
			terminal.send(`echo "kready$(6*7)"; 1..3 | % { $k = [Console]::ReadKey($true); "key=$($k.Key)+$($k.Modifiers)" }; echo "kend$(6*7)"\r`);
			let cancelled = false;
			let read = false;
			try {
				await until("the key reader runs", () => terminal.output().includes("kready42"), TERMINAL_WAIT_MS);
				cancelled = send(press("Tab", "Tab", { shiftKey: true })).defaultPrevented;
				send(press("F2", "F2", { shiftKey: true }));
				send(press("Home", "Home", { shiftKey: true }));
				await until("the keys are read", () => terminal.output().includes("kend42"), TERMINAL_WAIT_MS);
				read = true;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				const screen = JSON.stringify(terminal.screenText().trim().split("\n").slice(-6));
				throw new Error(`${message}; the terminal showed: ${screen}; output ends ${JSON.stringify(terminal.output().slice(-300))}`);
			} finally {
				// Left waiting in ReadKey, PowerShell would take the next checks' keys. Ctrl+C
				// alone may not end it (PowerShell stops the pipeline only once ReadKey
				// returns; the failed run's scroll-on-output looks as if its command lost its
				// first key that way), so give it keys until the loop is over, then clear
				// what reached the prompt.
				if (!read) {
					terminal.send("xxx");
					await until("the key reader ended after the failure", () => terminal.output().includes("kend42"), TERMINAL_WAIT_MS).catch(() => {});
					terminal.send("\x03");
					await sleep(200);
				}
			}
			const keys = [...terminal.output().matchAll(/key=(\w+)\+(\w+)/g)].slice(-3).map((match) => `${match[1]}+${match[2]}`);
			expect(keys.join(" ") === "Tab+Shift F2+Shift Home+Shift", `PowerShell read the keys as ${keys.join(" ") || "nothing"}`);
			expect(cancelled, "Shift+Tab was not cancelled, so the WebView would also move the focus");
			return `${table.length} keys give the right sequences; PowerShell reads Shift+Tab, Shift+F2, Shift+Home as those keys through ConPTY; the key is cancelled`;
		}

		// Through the terminal: `cat -v` (and the tty's echo) shows ESC as "^[".
		terminal.send("cat -v\r");
		await sleep(400);
		const optionAsAlt = boot.config.terminal.optionAsAlt;
		let typed = "keys=^[[Z^[[1;2Q^[[1;2H^[[97;6u";
		let cmdLeft = true;
		try {
			terminal.send("keys=");
			const cancelled = send(press("Tab", "Tab", { shiftKey: true })).defaultPrevented;
			expect(cancelled, "Shift+Tab was not cancelled, so the WebView would also move the focus");
			send(press("F2", "F2", { shiftKey: true }));
			send(press("Home", "Home", { shiftKey: true }));
			send(press("KeyA", "A", { ctrlKey: true, shiftKey: true }));
			if (isMac) {
				send(press("KeyA", "a", { ctrlKey: true, altKey: true }));
				send(press("KeyA", "\u00e5", { altKey: true }));
				boot.config.terminal.optionAsAlt = true;
				send(press("KeyB", "\u222b", { altKey: true }));
				// Cmd+Y is no shortcut of verTerm's: nothing is typed, and the key is
				// left uncancelled (for the menu).
				cmdLeft = !send(press("KeyY", "y", { metaKey: true })).defaultPrevented;
				typed += "^[^A\u00e5^[b";
			}
			terminal.send("=end\r");
			await until("the keys reach the program as their sequences", () => terminal.output().includes(`${typed}=end`), TERMINAL_WAIT_MS).catch((error) => {
				const line = terminal.output().split("keys=").at(-1)?.split("\n")[0] ?? "";
				throw new Error(`${error instanceof Error ? error.message : error}: got "keys=${line.trim()}"`);
			});
			expect(cmdLeft, "the terminal cancelled Cmd+Y, so the menu never gets it");
		} finally {
			boot.config.terminal.optionAsAlt = optionAsAlt;
			terminal.send("\x03");
			await sleep(200);
		}
		return `${table.length} keys give the right sequences; through cat -v: Shift+Tab (cancelled), Shift+F2, Shift+Home, Ctrl+Shift+A${isMac ? ", Ctrl+Option+A, Option+A (\u00e5), Option+B as Alt; Cmd+J types nothing" : ""}`;
	});

	await check("terminal-mouse", async () => {
		await init();
		const host = document.createElement("div");
		host.className = "terminal-host";
		Object.assign(host.style, { position: "fixed", left: "0", top: "0", width: "400px", height: "240px" });
		document.body.append(host);
		const testTerm = new Terminal({ scrollback: 100 });
		let received = "";
		let stopMouseWheel = () => {};
		let charWidth = 0;
		let charHeight = 0;
		const wheel = (deltaY: number) => {
			const canvas = host.querySelector("canvas")!;
			const bounds = canvas.getBoundingClientRect();
			host.dispatchEvent(new WheelEvent("wheel", {
				deltaY,
				clientX: bounds.left + charWidth * 2,
				clientY: bounds.top + charHeight * 2,
				bubbles: true,
				cancelable: true,
			}));
		};
		try {
			testTerm.open(host);
			charWidth = testTerm.renderer?.charWidth ?? 0;
			charHeight = testTerm.renderer?.charHeight ?? 0;
			expect(charWidth > 0 && charHeight > 0, "terminal cell metrics are unavailable");
			testTerm.onData((data) => (received += data));
			const stopWheel = attachMouseWheelReporting(testTerm, host, (data) => (received += data));
			const stopButtons = attachMouseButtonReporting(testTerm, host, (data) => (received += data), () => {});
			stopMouseWheel = () => {
				stopWheel();
				stopButtons();
			};
			testTerm.write("\x1b[?1049h");
			wheel(-33);
			expect(received === "\x1b[A", `alternate-screen wheel without tracking sent ${JSON.stringify(received)}`);
			received = "";

			testTerm.write("\x1b[?1006h");
			wheel(-33);
			expect(received === "\x1b[A", `SGR mode without mouse tracking sent ${JSON.stringify(received)}`);
			received = "";
			testTerm.write("\x1b[?1006l\x1b[?1000h");
			wheel(-33);
			expect(received === "\x1b[A", `mouse tracking without SGR sent ${JSON.stringify(received)}`);
			received = "";
			testTerm.write("\x1b[?1000l");

			for (const mode of [1000, 1002, 1003]) {
				testTerm.write(`\x1b[?${mode};1006h`);
				expect(testTerm.hasMouseTracking() && testTerm.getMode(1006), `mouse mode ${mode} with SGR was not enabled`);
				if (mode === 1000) {
					for (let i = 0; i < 4; i++) wheel(-8);
					expect(received.length === 0, `small wheel deltas reported too early: ${JSON.stringify(received)}`);
					wheel(-1);
					expect(received === "\x1b[<64;3;3M", `small wheel deltas sent ${JSON.stringify(received)} instead of an SGR wheel-up report at column 3, row 3`);
					received = "";
					for (let i = 0; i < 4; i++) wheel(8);
					expect(received.length === 0, `small wheel deltas reported too early: ${JSON.stringify(received)}`);
					wheel(1);
					expect(received === "\x1b[<65;3;3M", `small wheel deltas sent ${JSON.stringify(received)} instead of an SGR wheel-down report at column 3, row 3`);
					received = "";
					wheel(-400);
					expect(received === "\x1b[<64;3;3M".repeat(5), `large wheel delta sent ${JSON.stringify(received)} instead of 5 reports`);
					received = "";
					wheel(-1);
					expect(received.length === 0, `wheel remainder after the report limit was not discarded: ${JSON.stringify(received)}`);
					wheel(1);
					expect(received.length === 0, `wheel remainder after reversing direction was reported: ${JSON.stringify(received)}`);
				} else {
					wheel(-33);
					expect(received === "\x1b[<64;3;3M", `mouse mode ${mode} sent ${JSON.stringify(received)} instead of an SGR wheel-up report at column 3, row 3`);
					received = "";
					wheel(33);
					expect(received === "\x1b[<65;3;3M", `mouse mode ${mode} sent ${JSON.stringify(received)} instead of an SGR wheel-down report at column 3, row 3`);
				}
				received = "";
				testTerm.write(`\x1b[?${mode}l`);
			}
			testTerm.write("\x1b[?1000;1006h");
			const canvas = host.querySelector("canvas")!;
			const bounds = canvas.getBoundingClientRect();
			host.dispatchEvent(new WheelEvent("wheel", {
				deltaY: -33,
				clientX: bounds.right + 1000,
				clientY: bounds.bottom + 1000,
				bubbles: true,
				cancelable: true,
			}));
			expect(received === `\x1b[<64;${testTerm.cols};${testTerm.rows}M`, `out-of-bounds wheel sent ${JSON.stringify(received)} instead of a clamped report`);
			received = "";
			host.dispatchEvent(new WheelEvent("wheel", {
				deltaY: -33,
				clientX: bounds.left - 1000,
				clientY: bounds.top - 1000,
				bubbles: true,
				cancelable: true,
			}));
			expect(received === "\x1b[<64;1;1M", `wheel above and left of the grid sent ${JSON.stringify(received)} instead of a report at column 1, row 1`);
			received = "";
			testTerm.write("\x1b[?1000l\x1b[?1006l");
			received = "";

			// The left button (Issue #60): with tracking and SGR on, press, drag and release go to the
			// program (Claude Code's fullscreen mode selects and scrolls itself), not to the terminal's selection.
			const mouse = (type: string, column: number, row: number, init: MouseEventInit = {}) => {
				const grid = host.querySelector("canvas")!;
				const at = grid.getBoundingClientRect();
				grid.dispatchEvent(new MouseEvent(type, { clientX: at.left + charWidth * (column - 0.5), clientY: at.top + charHeight * (row - 0.5), button: 0, buttons: type === "mouseup" ? 0 : 1, bubbles: true, cancelable: true, ...init }));
			};
			const drag = (init: MouseEventInit = {}) => {
				mouse("mousedown", 3, 3, init);
				mouse("mousemove", 3, 3, init);
				mouse("mousemove", 4, 5, init);
				mouse("mousemove", 4, 99, init);
				mouse("mouseup", 4, 99, init);
			};
			drag();
			expect(received === "" && testTerm.hasSelection(), `a drag without mouse tracking sent ${JSON.stringify(received)} or selected nothing`);
			testTerm.clearSelection();
			received = "" as string;
			testTerm.write("\x1b[?1000;1006h");
			drag();
			expect(received === `\x1b[<0;3;3M\x1b[<0;4;${testTerm.rows}m`, `a drag with mode 1000 sent ${JSON.stringify(received)} instead of a press and a release only`);
			expect(!testTerm.hasSelection(), "a drag reported to the program also selected on the terminal");
			received = "";
			testTerm.write("\x1b[?1002h");
			drag({ altKey: true });
			expect(
				received === `\x1b[<8;3;3M\x1b[<40;4;5M\x1b[<40;4;${testTerm.rows}M\x1b[<8;4;${testTerm.rows}m`,
				`a drag with mode 1002 sent ${JSON.stringify(received)} instead of press, motion (one per cell, clamped to the grid, with Option) and release`,
			);
			received = "";
			drag({ shiftKey: true });
			expect(received === "" && testTerm.hasSelection(), `Shift+drag sent ${JSON.stringify(received)} instead of selecting on the terminal`);
			received = "" as string;
			// A click that goes to the program clears that selection (the canvas's own handler is skipped).
			mouse("mousedown", 2, 2);
			expect(!testTerm.hasSelection(), "a click reported to the program left the terminal's selection");
			// Released where the window got no mouseup (over another app): the next move ends the drag.
			mouse("mousemove", 3, 4, { buttons: 0 });
			mouse("mousemove", 5, 5);
			expect(received === "\x1b[<0;2;2M\x1b[<0;3;4m", `a drag released outside the window sent ${JSON.stringify(received)} instead of a press, a release, and nothing more`);
			received = "" as string;
			// The program stops tracking mid-drag (it ended): nothing more is sent to what runs next.
			mouse("mousedown", 2, 2);
			testTerm.write("\x1b[?1002l\x1b[?1000l");
			mouse("mousemove", 4, 4);
			mouse("mouseup", 4, 4);
			testTerm.write("\x1b[?1000;1002h");
			expect(received === "\x1b[<0;2;2M", `a drag after tracking stopped sent ${JSON.stringify(received)}`);
			testTerm.clearSelection();
			received = "" as string;
			// Back as the checks below expect: mode 1000 with SGR.
			testTerm.write("\x1b[?1002l");

			testTerm.write("\x1b[?1049l");
			testTerm.write(`${Array.from({ length: 80 }, (_, i) => `line-${i}`).join("\r\n")}\r\n`);
			wheel(-33);
			await sleep(250);
			expect(received === "\x1b[<64;3;3M", `normal-screen mouse tracking sent ${JSON.stringify(received)} instead of an SGR report`);
			expect(testTerm.getViewportY() === 0, "normal-screen wheel unexpectedly scrolled the scrollback while mouse reporting was enabled");
			received = "";
			testTerm.write("\x1b[?1000l\x1b[?1006l");
			wheel(-33);
			await sleep(250);
			expect(testTerm.getViewportY() > 0, "wheel did not scroll the normal-screen scrollback when mouse reporting was disabled");

			// The app's own terminal tab is wired the same way: with reporting on,
			// a wheel there reaches the program as an SGR report. `cat -v` shows
			// the ESC as "^[". Not on Windows (no `cat -v`).
			let tab = "tab wiring skipped on Windows";
			if (!isWindows) {
				const tabHost = terminal.el.querySelector<HTMLElement>(".terminal-host")!;
				const tabCanvas = tabHost.querySelector("canvas")!.getBoundingClientRect();
				const ready = `VERTERM_WHEEL_READY_${Date.now().toString(36)}`;
				terminal.send(`printf '\\033[?1000h\\033[?1006h${ready}\\n'; cat -v\r`);
				await until("mouse reporting on in the tab", () => terminal.output().includes(`${ready}\r\n`), 10_000);
				try {
					tabHost.dispatchEvent(new WheelEvent("wheel", {
						deltaY: -33,
						clientX: tabCanvas.left + 4,
						clientY: tabCanvas.top + 4,
						bubbles: true,
						cancelable: true,
					}));
					await until("wheel report reaches the program in the tab", () => terminal.output().includes("^[[<64;1;1M"), 10_000);
				} finally {
					// Leave the shell as the later checks expect it, even on failure.
					terminal.send("\x03");
					terminal.send("printf '\\033[?1000l\\033[?1006l'\r");
				}
				tab = "the app's terminal tab sends the report to the program";
			}
			return `${tab}; mouse reports work on either screen when enabled; otherwise alternate-screen arrows and normal-screen scrollback remain; modes 1000, 1002, and 1003 report buttons 64/65 at the correct cell, small deltas accumulate, excess deltas are discarded, and coordinates clamp to the grid; a left-button drag goes to a tracking program (press/release, motion only with 1002, clamped, Option as a modifier) instead of selecting, and Shift+drag or no tracking selects on the terminal`;
		} finally {
			stopMouseWheel();
			testTerm.dispose();
			host.remove();
		}
	});

	await check("scroll-on-output", async () => {
		// Output does not pull someone reading the scrollback down to the bottom
		// (#68; Ghostty's default scroll-to-bottom = keystroke, no-output).
		await init();
		const host = document.createElement("div");
		Object.assign(host.style, { position: "fixed", left: "0", top: "0", width: "400px", height: "240px" });
		document.body.append(host);
		const testTerm = new Terminal({ cols: 40, rows: 10, scrollback: 1_000_000 });
		try {
			testTerm.open(host);
			const lines = (from: number, count: number) => new TextEncoder().encode(Array.from({ length: count }, (_, i) => `line-${from + i}\r\n`).join(""));
			testTerm.write(lines(0, 100));
			testTerm.scrollLines(-10);
			expect(testTerm.getViewportY() === 10, `the test could not scroll up (viewport ${testTerm.getViewportY()})`);
			writeKeepingView(testTerm, lines(100, 5));
			const kept = testTerm.getViewportY();
			expect(kept === 15, `output moved the view: ${kept} lines back, expected 15 (10 + the 5 new lines)`);
			// ghostty-web on its own scrolls to the bottom on every write (what writeKeepingView prevents).
			testTerm.write(lines(105, 1));
			expect(testTerm.getViewportY() === 0, "ghostty-web no longer scrolls to the bottom on output: writeKeepingView may not be needed");
			writeKeepingView(testTerm, lines(106, 5));
			expect(testTerm.getViewportY() === 0, "output scrolled up a view that was at the bottom");
		} finally {
			testTerm.dispose();
			host.remove();
		}

		// The app's own tab: output from the shell keeps the view, input brings it down.
		workspaces.switchTo(first);
		layout.revealView(terminal);
		// Enough scrollback to scroll back into, whatever the earlier checks left.
		terminal.send(isWindows ? `1..40 | % { "sfill-$_" }\r` : `seq -f 'sfill-%g' 1 40\r`);
		await until("scrollback filled", () => terminal.output().includes("sfill-40"), 15_000);
		await sleep(200);
		terminal.send(isWindows ? `Start-Sleep 1; 1..30 | % { "sok-$_" }\r` : `sleep 1; seq -f 'sok-%g' 1 30\r`);
		terminal.scrollBack(20);
		expect(terminal.viewportY() === 20, `the tab could not scroll up (viewport ${terminal.viewportY()})`);
		await until("output while scrolled up", () => terminal.output().includes("sok-30"), 15_000);
		const kept = terminal.viewportY();
		expect(kept >= 20, `the shell's output moved the tab's view to ${kept} lines back (it was 20)`);
		terminal.send("");
		expect(terminal.viewportY() === 0, `sending to the shell left the view ${terminal.viewportY()} lines back`);
		terminal.scrollBack(20);
		terminal.paste("");
		expect(terminal.viewportY() === 0, `a paste left the view ${terminal.viewportY()} lines back`);
		return `the view stays on the same lines while output arrives, and stays at the bottom when it was there; in the tab, output kept the view ${kept} lines back, sending and pasting brought it to the bottom`;
	});

	await check("terminal-find", async () => {
		workspaces.switchTo(first);
		layout.revealView(terminal);
		// Three matching lines, then enough lines to push them into the scrollback.
		// The command line itself must not match: the shell computes "42" and
		// appends the last full-width character from a variable.
		terminal.send(
			isWindows
				? `$z='索'; 1..3 | % { "tf$(6*7)q $_ 全角検$z" }; 1..200; echo "tfend$(6*7)"\r`
				: `z=索; for i in 1 2 3; do echo "tf$((6*7))q $i 全角検$z"; done; seq 1 200; echo tfend$((6*7))\r`,
		);
		await until("search lines printed", () => terminal.output().includes("tfend42"), 15_000);
		await sleep(300);
		// Cmd+F (Ctrl+Shift+F) pressed in the terminal reaches its find, as in a file.
		expect(layout.activeView === terminal, "the terminal is not the focused tab");
		const findKey = new KeyboardEvent("keydown", { key: isMac ? "f" : "F", code: "KeyF", metaKey: isMac, ctrlKey: !isMac, shiftKey: !isMac, bubbles: true, cancelable: true });
		(terminal.inputElement() ?? terminal.el).dispatchEvent(findKey);
		expect(findKey.defaultPrevented, "the find shortcut was not taken as a shortcut in the terminal");
		const bar = terminal.el.querySelector<HTMLElement>(".find-bar");
		const input = terminal.el.querySelector<HTMLInputElement>(".find-input");
		expect(bar && input && !bar.hidden, "the terminal find bar did not open");
		expect(document.activeElement === input, "the find box did not take the keyboard");
		const finder = terminal.finder;
		const counter = () => bar.querySelector(".find-count")?.textContent ?? "";
		/** The current match is the selection, and its row is on screen. */
		const shown = (index: number, text: string) => {
			const current = finder.current();
			expect(current, `no current match (${counter()})`);
			expect(current.match === finder.matches()[index], `match ${index + 1} is not the current one (${counter()})`);
			expect(current.selected === text, `the selection is ${JSON.stringify(current.selected)}, not ${JSON.stringify(text)}`);
			expect(current.viewRow >= 0 && current.viewRow < current.rows, `match ${index + 1} is not scrolled into view (row ${current.viewRow} of ${current.rows})`);
			return current;
		};

		// Several matches, case-insensitive, all in the scrollback; next and previous wrap around.
		const many = await finder.search("TF42Q");
		expect(many === 3, `expected 3 matches for "TF42Q", got ${many}`);
		const rows = finder.matches().map((match) => match.row);
		expect(rows[0]! < rows[1]! && rows[1]! < rows[2]!, `matches are not in order: rows ${rows.join(", ")}`);
		expect(counter() === "1 / 3", `the counter reads "${counter()}"`);
		shown(0, "tf42q");
		// The button, clicked as a user does: the click bubbles to the document,
		// where ghostty-web drops the selection unless the bar keeps it.
		// (It does so only when the mouse went down outside the terminal, as here.)
		const next = bar.querySelector<HTMLElement>('[title^="次へ"]')!;
		for (const type of ["mousedown", "mouseup", "click"]) next.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 }));
		expect(counter() === "2 / 3", `after next the counter reads "${counter()}"`);
		shown(1, "tf42q");
		finder.step(-1);
		finder.step(-1);
		expect(counter() === "3 / 3", `previous from the first match did not wrap (${counter()})`);
		shown(2, "tf42q");
		input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
		expect(counter() === "1 / 3", `Enter on the last match did not wrap to the first (${counter()})`);
		shown(0, "tf42q");
		// Enter that confirms an IME conversion does not move: flagged as composing,
		// or (WebKit, after compositionend) only marked with keyCode 229.
		input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true }));
		const confirm = new KeyboardEvent("keydown", { key: "Enter" });
		Object.defineProperty(confirm, "keyCode", { value: 229 });
		input.dispatchEvent(confirm);
		expect(counter() === "1 / 3", `the Enter that confirms a conversion moved to another match (${counter()})`);

		// What is typed or pasted in the box stays there: none of it reaches the shell.
		const typed = "tfbox" + "typed";
		for (const key of typed) input.dispatchEvent(new KeyboardEvent("keydown", { key, code: `Key${key.toUpperCase()}`, bubbles: true, cancelable: true }));
		const pasteData = new DataTransfer();
		pasteData.setData("text/plain", typed);
		input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: pasteData, bubbles: true, cancelable: true }));
		input.dispatchEvent(new CompositionEvent("compositionend", { data: typed, bubbles: true }));
		terminal.send(isWindows ? 'echo "tfprobe$(1+1)"\r' : "echo tfprobe$((1+1))\r");
		await until("probe after typing in the box", () => terminal.output().includes("tfprobe2"), 10_000);
		expect(!terminal.output().includes(typed), "text typed or pasted in the find box reached the shell");

		// Nothing found, then output brings two matches: Shift+Enter collects them
		// again and steps back to the last one (not forward to the first).
		expect((await finder.search("tfzero")) === 0, "text not printed yet was found");
		terminal.send(isWindows ? "echo ('tfze'+'ro1'); echo ('tfze'+'ro2')\r" : "echo tfze''ro1; echo tfze''ro2\r");
		await until("two matches printed", () => terminal.output().includes("tfzero2"), 10_000);
		input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true }));
		expect(counter() === "2 / 2", `Shift+Enter after an empty search went to "${counter()}", not the last match`);

		// Full-width text: each character takes two cells, and the second reads as empty.
		const wide = await finder.search("角検索");
		expect(wide === 3, `expected 3 matches for "角検索", got ${wide}`);
		const firstWide = shown(0, "角検索");
		expect(firstWide.match.end - firstWide.match.start === 5, `"角検索" covers cells ${firstWide.match.start}-${firstWide.match.end}, not six cells`);
		workspaces.switchTo(first);
		await shot("terminal-find");

		// The alternate screen (vim, less): the line it shows is found once and
		// selected. Not on Windows: the check switches with
		// printf, and how ConPTY passes the alternate screen on is not verified
		// (see docs/platforms.md).
		let alternate = "alternate screen skipped on Windows";
		if (!isWindows) {
			terminal.send("printf '\\033[?1049h\\033[2J\\033[Htf%salt\\n' $((6*7))\r");
			try {
				await until("text on the alternate screen", () => terminal.screenText().includes("tf42alt"), 10_000);
				const onAlternate = await finder.search("TF42");
				expect(onAlternate === 1, `on the alternate screen "TF42" matched ${onAlternate} times, not just the line shown`);
				shown(0, "tf42");
				alternate = "the alternate screen searched alone";
			} finally {
				terminal.send("printf '\\033[?1049l'\r");
			}
			await sleep(300);
		}
		input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
		expect(bar.hidden && finder.current() === null, "Escape did not close the bar and drop the match");
		expect(document.activeElement === terminal.inputElement(), "closing the bar did not give the keyboard back to the terminal");
		// Typed, then closed at once: the pending search must not run and select a match afterwards.
		terminal.find?.();
		input.value = "tf42q";
		input.dispatchEvent(new Event("input"));
		input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
		await sleep(400);
		expect(bar.hidden && finder.current() === null, "a search typed just before closing ran after the bar closed");

		// Each pane's terminal has its own search; Cmd+F follows the focused pane.
		const panes = layout.paneCount;
		const paneOf = (view: TerminalTab) => view.el.closest<HTMLElement>(".pane")!;
		layout.split("row");
		const other = layout.activeView as TerminalTab | null;
		try {
			expect(other && other !== terminal && other.kind === "terminal", "splitting did not open a second terminal");
			await withTimeout(other.whenReady, 30_000, "split terminal ready");
			paneOf(terminal).dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			layout.activeView?.find?.();
			expect((await terminal.finder.search("tf42q")) === 3, "the first terminal lost its matches");
			paneOf(other).dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			expect(layout.activeView === other, "the other pane did not take focus");
			layout.activeView.find?.();
			const otherInput = other.el.querySelector<HTMLInputElement>(".find-input");
			expect(otherInput && document.activeElement === otherInput, "Cmd+F in the other pane did not open its own find bar");
			const elsewhere = await other.finder.search("tf42q");
			expect(elsewhere === 0, `the other terminal found ${elsewhere} matches for text only the first printed`);
			expect(other.el.querySelector(".find-count")?.textContent === "0 件", "no matches is not reported as 0 件");
			expect(counter() === "1 / 3" && !bar.hidden, `the first terminal's search changed when the other searched (${counter()})`);
			paneOf(terminal).dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			layout.activeView?.find?.();
			expect(document.activeElement === input, "Cmd+F back in the first pane did not focus its find bar");
			await until("search again on reopening", () => counter() === "1 / 3", 3000);
		} finally {
			if (other && other !== terminal) layout.closeView(other);
			terminal.finder.close();
		}
		expect(layout.paneCount === panes, `closing the split left ${layout.paneCount} panes`);

		// A full scrollback: every keystroke in the box reads all of it again.
		const lines = boot.config.terminal.scrollback + 200;
		terminal.send(isWindows ? `1..${lines}; echo "tfull$(6*7)"\r` : `seq 1 ${lines}; echo tfull$((6*7))\r`);
		await until("scrollback filled", () => terminal.output().includes("tfull42"), 60_000);
		await sleep(300);
		const started = performance.now();
		const none = await terminal.finder.search("no-such-text-here");
		const fullMs = Math.round(performance.now() - started);
		// The whole setting's worth of lines is kept (see scrollbackBytes in
		// terminal.ts) and searched. Generous ceiling: this guards against regressions.
		const scanned = terminal.finder.scanned();
		const reader = terminal.finder.reader();
		// Typing more of the query with no output in between reads no row again (#83).
		const typedAt = performance.now();
		const more = await terminal.finder.search("no-such-text-here-either");
		const typedMs = Math.round(performance.now() - typedAt);
		const rescanned = terminal.finder.scanned();
		const last = await terminal.finder.search("tfull42");
		// Output while the box stays open: the kept text is dropped and the new line found.
		terminal.send(isWindows ? `echo "tnew$(6*7)"\r` : `echo tnew$((6*7))\r`);
		await until("a new line after the kept text", () => terminal.output().includes("tnew42"), 15_000);
		const fresh = await terminal.finder.search("tnew42");
		const reread = terminal.finder.scanned();
		terminal.finder.close();
		expect(none === 0 && more === 0, `found ${none} / ${more} matches for text that was never printed`);
		expect(scanned >= boot.config.terminal.scrollback, `only ${scanned} lines were searched after printing ${lines}`);
		expect(fullMs < 500, `searching ${scanned} lines took ${fullMs} ms`);
		// ghostty-web's internals are read directly (a pinned version): a change there falls back to the public API.
		expect(reader === "wasm", `the rows were read through ${reader}, not ghostty-web's WASM terminal (its internals changed?)`);
		expect(rescanned === 0, `searching again with no output read ${rescanned} lines again`);
		expect(last === 1, `the last line printed was found ${last} times on the kept text (expected 1)`);
		expect(fresh === 1 && reread > 0, `after new output, "tnew42" was found ${fresh} times reading ${reread} lines (expected once, reading the rows again)`);
		return `3 matches in the scrollback, next / previous wrap around, each scrolled into view and selected; "角検索" matched over six cells; ${alternate}; typing in the box does not reach the shell; each pane searches its own terminal; a full scrollback (${scanned} lines kept of ${lines} printed, setting ${boot.config.terminal.scrollback}) searched in ${fullMs} ms (read through ${reader}), searched again with no output in ${typedMs} ms reading no line; new output read again and found`;
	});

	await check("encoding", async () => {
		// 1. The shell must be told it is on a UTF-8 terminal even when the app
		//    was started without LANG (from Finder), or Japanese turns into
		//    <e6><97><a5> and ???.
		let charmap = "n/a on Windows";
		if (!isWindows) {
			terminal.send("echo charmap=$(locale charmap)\r");
			await until("locale", () => /charmap=\S+/.test(terminal.output().split("echo charmap").pop() ?? ""), 10_000);
			charmap = /charmap=(\S+)/.exec(terminal.output().split("echo charmap").pop()!)![1]!;
			expect(charmap === "UTF-8", `the shell's character set is ${charmap}`);
		}
		// 2. A long run of 3-byte characters crosses many read boundaries; none
		//    may come out as a replacement character.
		terminal.send(`${isWindows ? 'Write-Host ("あ" * 6000)' : "printf 'あ%.0s' $(seq 1 6000); echo"}\r`);
		await until("japanese output", () => (terminal.output().match(/あ/g)?.length ?? 0) >= 6000, 15_000);
		await sleep(400);
		const screen = fixWideSpacing(terminal.screenText());
		expect(screen.includes("あああ"), `the screen does not show the characters: ${JSON.stringify(screen.slice(0, 200))}`);
		expect(!screen.includes("\uFFFD"), "replacement characters on screen: a character was split between chunks");
		// 3. Legacy Japanese encodings open as text, not as mojibake.
		const sjis = decodeText(new Uint8Array([0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea]));
		const euc = decodeText(new Uint8Array([0xc6, 0xfc, 0xcb, 0xdc, 0xb8, 0xec]));
		expect(sjis?.text === "日本語" && sjis.encoding === "shift_jis", `Shift_JIS decoded as ${JSON.stringify(sjis)}`);
		expect(euc?.text === "日本語" && euc.encoding === "euc-jp", `EUC-JP decoded as ${JSON.stringify(euc)}`);
		return `shell charset ${charmap}; 6000 full-width characters without a split; Shift_JIS and EUC-JP files decode`;
	});

	await check("markdown", async () => {
		const view = (await open("sample.md")) as MarkdownTab;
		await withTimeout(view.settled(), 30_000, "mermaid render");
		const count = (selector: string) => view.el.querySelectorAll(`.markdown-body ${selector}`).length;
		const heading = view.el.querySelector(".markdown-body h1")?.textContent ?? "";
		expect(heading, "no <h1> rendered");
		expect(count("pre code [class^='hljs-']") > 0, "code block was not syntax highlighted");
		expect(count("table tr") > 0, "table was not rendered");
		expect(count(".mermaid-diagram svg") === 1, "mermaid diagram was not rendered");
		expect(count(".katex") >= 2, `math was not rendered (${count(".katex")} of 2)`);
		expect(count("li.task input[type=checkbox]") === 2, "task list checkboxes missing");
		// Raw HTML is rendered (READMEs use it), comments are not shown, and nothing in it can run.
		expect(count("div[align=center] sub") === 1, "raw HTML is not rendered");
		expect(!view.el.querySelector(".markdown-body")!.textContent!.includes("表示されません"), "an HTML comment is shown as text");
		const hostile = renderMarkdown(
			[
				'<img src="x" onerror="window.__vertermXss = 1"><script>window.__vertermXss = 1</script><a href="javascript:void(0)" style="color:red">x</a>',
				'<a href="java&#9;script:window.__vertermXss=1">tab</a> <a href="&#1;javascript:window.__vertermXss=1">ctl</a>',
				'<img src="x.png" usemap="#m" referrerpolicy="unsafe-url"><map name="m"><area shape="default" href="https://example.invalid/"></map>',
				'<img name="createElement"><img name="getElementById"><p id="stage">id</p><form><input name="body"></form>',
				'<svg><a xlink:href="javascript:window.__vertermXss=1"><text>s</text></a></svg><div class="settings-backdrop menu">spoof</div>',
			].join("\n\n"),
		).article;
		document.body.append(hostile);
		await sleep(100);
		const clobbered = typeof document.createElement !== "function" || typeof document.getElementById !== "function" || document.getElementById("stage")?.tagName !== "MAIN";
		hostile.remove();
		expect(!("__vertermXss" in window), "script from Markdown ran");
		expect(!clobbered, "Markdown replaced the document's own properties or ids");
		const left = hostile.querySelector("script, svg, map, area, form, [onerror], [style], [name], [id], [usemap], [referrerpolicy='unsafe-url'], img:not([referrerpolicy='no-referrer']), .menu, .settings-backdrop");
		expect(!left, `unsafe HTML survived in the preview: <${left?.tagName.toLowerCase()}>`);
		const hrefs = [...hostile.querySelectorAll("a")].map((a) => a.getAttribute("href")).filter(Boolean);
		expect(hrefs.length === 0, `unsafe link targets survived: ${hrefs.join(", ")}`);
		// In-page links reach headings under GitHub's names for them, and places the document names with raw HTML.
		const anchored = renderMarkdown(
			["## snake_case_name", "## A & B", "## 設定（config）", "## A & B", '<a name="Old-Name"></a>', "", '<h3 id="by-id">x</h3>', "", '<img name="not-a-link" src="x.png">'].join("\n"),
		).article;
		const reached = ["snake_case_name", "a--b", "設定config", "a--b-1", "old-name", "by-id", "not-a-link"].map((name) => findAnchor(anchored, name)?.localName ?? "none").join(" ");
		expect(reached === "h2 h2 h2 h2 a h3 none", `in-page links reach: ${reached}`);
		expect(!anchored.querySelector("[id], [name]"), "an id or a name survived in the preview");
		// Formulas are laid out by KaTeX's inline styles, which must survive the clean-up.
		expect(count(".katex [style]") > 0, "math lost its layout (inline styles stripped)");
		// The token is no longer in the address, where a referrer or a copied URL could leak it.
		expect(!location.search.includes("t="), "the API token is still in the page URL");
		const scroller = view.el.querySelector<HTMLElement>(".viewer-scroll")!;
		expect(
			scroller.clientHeight > 100 && scroller.scrollHeight > scroller.clientHeight,
			`preview is not scrollable (${scroller.clientHeight} of ${scroller.scrollHeight}px visible)`,
		);
		const outline = view.el.querySelectorAll(".outline-item").length;
		expect(outline >= 5, `outline has ${outline} headings`);
		expect(count(".copy-code") >= 2, "code blocks have no copy button");
		// Re-rendering (as on every save) must show the diagram at once, from the cache.
		view.setMode("source");
		view.setText(`${await files.fileBytes("sample.md").then((bytes) => new TextDecoder().decode(bytes))}\n`);
		view.setMode("preview");
		expect(count(".mermaid-diagram svg") === 1, "the diagram flashed back to source on re-render");
		view.setMode("source");
		view.setText(new TextDecoder().decode(await files.fileBytes("sample.md")));
		view.setMode("preview");
		// A diagram holds the theme's colours: switched in the settings, an open preview's diagrams are drawn again, in place.
		const diagram = () => view.el.querySelector(".mermaid-diagram")?.innerHTML.toLowerCase() ?? "";
		const page = document.documentElement.style;
		const accent = page.getPropertyValue("--accent");
		page.setProperty("--accent", "#123456");
		view.configChanged?.();
		await withTimeout(view.settled(), 30_000, "diagram in the new colours");
		const recolored = diagram().includes("#123456");
		page.setProperty("--accent", accent);
		view.configChanged?.();
		await withTimeout(view.settled(), 30_000, "diagram back in the theme's colours");
		expect(recolored && !diagram().includes("#123456") && diagram().includes("<svg"), `the diagram did not follow the accent (${recolored ? "kept the new one" : "kept the old one"})`);
		return `h1="${heading}", highlight + table + mermaid + ${count(".katex")} formulas + tasks, outline=${outline}`;
	});

	await check("pdf", async () => {
		const view = (await open("sample.pdf")) as PdfTab;
		const firstPage = await withTimeout(view.firstPage, 40_000, "pdf first page render");
		// Judge what is on screen after things settle, not just the first render.
		await sleep(1200);
		const shown = view.el.querySelector<HTMLCanvasElement>('.pdf-page[data-page="1"] canvas');
		expect(shown, "page 1 has no canvas on screen");
		const paint = inspectCanvas(shown);
		const stats = `paper=${(paint.paper * 100).toFixed(1)}% ink=${(paint.ink * 100).toFixed(2)}%`;
		// A real page is mostly white paper with some ink. An unpainted canvas is
		// transparent (paper=0), an all-white one has no ink.
		expect(paint.paper >= 0.5, `page 1 was not painted (${stats})`);
		expect(paint.ink >= 0.001, `page 1 is blank (${stats})`);
		const spans = await until("text layer", () => view.el.querySelectorAll(".textLayer span").length);
		view.goToPage(2);
		await until("page jump", () => view.currentPage() === 2, 5000);
		const widthOf = () => view.el.querySelector<HTMLElement>(".pdf-page")!.offsetWidth;
		const fitted = widthOf();
		view.zoom?.(1);
		await until("zoom in", () => widthOf() > fitted * 1.1, 5000);
		view.zoom?.(0);
		await until("zoom reset", () => Math.abs(widthOf() - fitted) < 2, 5000);
		await until("page redrawn after zoom", () => view.el.querySelector('.pdf-page[data-page="1"] canvas'), 10_000);
		// A page far out of view gives its canvas back, and gets it again on return.
		// "Far" is past the observer's 600 px margin (viewers/pdf.ts), so zoom in
		// until a page is taller than the view plus that margin: in a small
		// window (CI) the fitted page is small, and a fixed factor is not enough.
		const scroller = view.el.querySelector<HTMLElement>(".pdf-page")!.parentElement!;
		const pageOne = () => view.el.querySelector<HTMLElement>('.pdf-page[data-page="1"]');
		while (pageOne()!.offsetHeight < scroller.clientHeight + 800) {
			const before = widthOf();
			view.zoom?.(1);
			const grew = await until("zoom in further", () => widthOf() > before, 5000).then(() => true, () => false);
			if (!grew) break; // at the largest zoom
		}
		expect(
			pageOne()!.offsetHeight >= scroller.clientHeight + 800,
			`a page (${pageOne()!.offsetHeight}px) cannot be zoomed past the ${scroller.clientHeight}px view and its margin`,
		);
		scroller.scrollTop = 0;
		await until("page 1 text layer", () => pageOne()?.querySelector("canvas") && pageOne()?.querySelector(".textLayer"), 10_000);
		scroller.scrollTop = scroller.scrollHeight;
		await until("page 1 released its canvas", () => !pageOne()?.querySelector("canvas"), 10_000);
		expect(pageOne()?.querySelector(".textLayer"), "page 1 lost its text layer with the canvas");
		scroller.scrollTop = 0;
		await until("page 1 drawn again", () => pageOne()?.querySelector("canvas"), 10_000);
		view.zoom?.(0);
		await until("zoom reset again", () => Math.abs(widthOf() - fitted) < 2, 5000);
		return `pages=${firstPage.pages}, painted (${stats}), selectable text spans=${spans}, jumped to page 2, canvas released out of view`;
	});

	await check("find-in-file", async () => {
		const pdf = layout.activeView as PdfTab;
		const inPdf = await pdf.finder.search("verTerm");
		expect(inPdf > 0, "no match for 'verTerm' in the PDF");
		pdf.finder.close();
		const markdown = (await open("sample.md")) as MarkdownTab;
		markdown.find?.();
		const input = markdown.el.querySelector<HTMLInputElement>(".find-input");
		expect(input, "find bar did not open");
		input.value = "markdown";
		input.dispatchEvent(new Event("input"));
		const counter = await until("markdown find count", () => {
			const text = markdown.el.querySelector(".find-count")?.textContent ?? "";
			return /^\d+ \/ \d+$/.test(text) ? text : null;
		}, 5000);
		input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
		// Text whose lower case is longer ("İ" -> "i̇") must not shift the marks onto the wrong letters.
		const scope = document.body.appendChild(h("div", null, "İİstanbul ABC (a.b) abc"));
		try {
			const bar = createFindBar(scope, () => scope);
			const found = await bar.search("abc");
			const marked = CSS.highlights.get("verterm-find-current");
			const text = marked ? [...marked][0]?.toString() : "";
			expect(found === 2 && text === "ABC", `searching "abc" after "İİ" found ${found}, marked "${text}"`);
			expect((await bar.search("(a.b)")) === 1, "a search with ( . ) was read as a pattern");
			bar.close();
		} finally {
			scope.remove();
		}
		return `pdf: ${inPdf} matches, markdown preview: ${counter}`;
	});

	await check("open-beside", async () => {
		// Files were opened while the terminal was in front: it must still be visible.
		const visible = layout.visibleViews().map((view) => view.kind);
		expect(visible.includes("terminal"), `the terminal is hidden behind a file (visible: ${visible.join(", ")})`);
		expect(layout.paneCount === 2, `expected the files in a second pane, got ${layout.paneCount} pane(s)`);
		return `terminal stays visible; files share the neighbouring pane (visible: ${visible.join(" | ")})`;
	});

	await check("session", async () => {
		const saved = workspaces.snapshot()[0]!.layout;
		const kinds = (state: typeof saved): string[] =>
			state.type === "split" ? [...kinds(state.a), "|", ...kinds(state.b)] : state.tabs.map((tab) => tab.kind);
		const copy = workspaces.create(boot.root, saved);
		await sleep(600);
		const restored = kinds(copy.workspace.layout.serialize()).join(" ");
		const expected = kinds(saved).join(" ");
		const panes = copy.workspace.layout.paneCount;
		const rendered = copy.workspace.layout.el.querySelectorAll(".markdown-body h1").length;
		workspaces.close(copy.workspace);
		workspaces.switchTo(first);
		expect(restored === expected, `restored "${restored}" from "${expected}"`);
		expect(panes === layout.paneCount, `restored ${panes} panes from ${layout.paneCount}`);
		expect(rendered > 0, "a restored Markdown tab did not render");

		// Per folder: once its layout has been saved, opening the folder again continues from it.
		await api.saveSession({ version: 1, workspaces: workspaces.snapshot(), active: 0, sidebarWidth: null, panelWidth: null, sidebarHidden: false, panelHidden: false });
		const reopened = await workspaces.open(boot.root);
		await sleep(400);
		const again = kinds(reopened.workspace.layout.serialize()).join(" ");
		workspaces.close(reopened.workspace);
		workspaces.switchTo(first);
		expect(again === expected, `reopening the folder gave "${again}", not its saved "${expected}"`);

		// A terminal behind another tab starts only when it is shown: until then it is named after the folder it will start in, not the workspace's.
		const separator = isWindows ? "\\" : "/";
		const inDocs = `${boot.root.path}${separator}docs`;
		const behind = workspaces.create(boot.root, { type: "pane", tabs: [{ kind: "terminal", cwd: null }, { kind: "terminal", cwd: inDocs }], active: 0, focused: true });
		try {
			const [front, back] = workspaces.terminals(behind.workspace);
			expect(front && back && back.status === null, "the terminal behind another has started");
			expect(folderOf(back) === inDocs, `a terminal not started yet is said to be in ${folderOf(back)}`); // what keeps its worktree from being cleaned up
			expect(front.title === boot.root.display && back.title === `${boot.root.display}${separator}docs`, `restored terminals are named ${JSON.stringify([front.title, back.title])}`);
			const named = back.title;
			behind.workspace.layout.revealView(back);
			await until("the terminal reports its folder once shown", () => back.status?.cwd);
			expect(back.title === named, `the restored terminal's name changed from ${named} to ${back.title} when shown`);
		} finally {
			workspaces.close(behind.workspace);
			workspaces.switchTo(first);
		}
		return `layout restored from a snapshot, and again when the folder is reopened: ${restored}`;
	});

	await check("folder-layout", async () => {
		// samples/smoke-layout with its own .verterm/layout.json, opened as a folder. The
		// commands print a sum, so a match means they ran (the typed line has no result).
		const sum = (name: string, a: number, b: number) => (isWindows ? `Write-Output ("${name}_" + (${a}+${b}))` : `echo ${name}_$((${a}+${b}))`);
		const file = (layoutA: string, layoutB: string, palette: string) =>
			JSON.stringify({
				layout: { direction: "row", ratio: 0.4, a: { tabs: [{ command: layoutA }] }, b: { tabs: [{ cwd: "sub", command: layoutB }] } },
				commands: [{ name: "smoke", command: palette }],
			});
		const terminalsOf = (workspace: Workspace) => workspace.layout.views().filter((view): view is TerminalTab => view.kind === "terminal");
		const opened: Workspace[] = [];
		const barOf = (view: TerminalTab) => view.el.querySelector<HTMLElement>(".layout-approval");
		const setFile = async (text: string | null) => (await api.smokeFolderLayout(text)).root!;
		try {
			const root = await setFile(file(sum("LAYOUT_A", 1, 1), `${isWindows ? "(Get-Location).Path" : "pwd"}; ${sum("LAYOUT_B", 2, 2)}`, sum("PALETTE", 3, 3)));
			const info = await api.folderLayout(root.id);
			expect(info.layoutSource === "repo" && !info.trusted && info.commands.length === 1 && info.error === null, `read the folder's file as ${JSON.stringify(info)}`);

			// Opening the folder: its split, and a question before anything runs.
			const opening = await workspaces.open(root);
			opened.push(opening.workspace);
			expect(opening.workspace.layout.paneCount === 2, `the folder opened with ${opening.workspace.layout.paneCount} pane(s), not its layout's 2`);
			const [left, right] = terminalsOf(opening.workspace);
			expect(left && right, "the layout's two terminals are missing");
			await withTimeout(Promise.all([left.whenReady, right.whenReady]), 30_000, "layout terminals ready");
			const bar = await until("the question before running", () => barOf(left));
			await shot("layout-approval");
			const listed = [...bar.querySelectorAll("code")].map((code) => code.textContent);
			// Every command the approval covers, the palette's too.
			expect(JSON.stringify(listed) === JSON.stringify([left.startCommand, right.startCommand, info.commands[0]!.command]), `the question lists ${JSON.stringify(listed)}`);
			await sleep(800);
			expect(!left.output().includes("LAYOUT_A_2"), "a command of the folder's file ran before it was approved");
			const hasKey = (value: unknown, key: string): boolean =>
				!!value && typeof value === "object" && (key in value || Object.values(value).some((inner) => hasKey(inner, key)));
			expect(!hasKey(left.state?.(), "command"), "a layout command went into the saved session");
			bar.querySelector<HTMLButtonElement>(".layout-approval-run")!.click();
			await until("the layout's commands ran", () => (left.output().includes("LAYOUT_A_2") && right.output().includes("LAYOUT_B_4") ? true : null));
			expect(/smoke-layout[\\/]sub/.test(right.output()), "the second terminal did not start in the layout's cwd (sub)");
			expect(!barOf(left), "the question stayed after running");
			const approved = await api.folderLayout(root.id);
			expect(approved.trusted, "running did not remember the approval");

			// A folder command (command palette), now approved: runs in a new tab at once.
			workspaces.runFolderCommand(opening.workspace, approved.commands[0]!, approved);
			const extra = terminalsOf(opening.workspace).find((view) => view !== left && view !== right)!;
			await until("the folder command ran", () => (extra?.output().includes("PALETTE_6") ? true : null));

			// A changed file asks again, and 実行しない runs nothing. An approval of the old content no longer counts.
			const changedText = file(sum("CHANGED", 4, 4), sum("CHANGED_B", 5, 5), sum("PALETTE", 3, 3));
			await setFile(changedText);
			const changed = await api.folderLayout(root.id);
			expect(!changed.trusted, "a changed file kept the earlier approval");
			expect(!(await api.trustFolderLayout(root.id, info.hash!)), "approving the old content was accepted for the changed file");
			const second = workspaces.openFolderLayout(root, changed)!;
			opened.push(second.workspace);
			const [again] = terminalsOf(second.workspace);
			await withTimeout(again!.whenReady, 30_000, "second layout ready");
			const secondBar = await until("the question for the changed file", () => barOf(again!));
			secondBar.querySelector<HTMLButtonElement>(".layout-approval-skip")!.click();
			await sleep(800);
			expect(!again!.output().includes("CHANGED_8") && !barOf(again!), "実行しない ran the command or left the question");

			// Saved for the user: the same split, with only the commands that ran (none of the ones left unapproved).
			const commandsIn = (state: LayoutState | null): string[] =>
				!state ? [] : state.type === "split" ? [...commandsIn(state.a), ...commandsIn(state.b)] : state.tabs.flatMap((tab) => (tab.kind === "terminal" && tab.command ? [tab.command] : []));
			expect(await workspaces.saveFolderLayout(second.workspace, "personal"), "saving the layout for the user failed");
			const unapproved = await api.folderLayout(root.id);
			expect(unapproved.layoutSource === "personal" && commandsIn(unapproved.layout).length === 0, `saved commands that did not run: ${JSON.stringify(commandsIn(unapproved.layout))}`);
			expect(await workspaces.saveFolderLayout(opening.workspace, "personal"), "saving the layout for the user failed");
			const personal = await api.folderLayout(root.id);
			const sorted = (list: (string | null)[]) => [...list].sort().join("|");
			// The layout's own commands; the palette's run is not part of the layout.
			expect(sorted(commandsIn(personal.layout)) === sorted([left.startCommand, right.startCommand]), `saved ${JSON.stringify(commandsIn(personal.layout))}`);

			// Written to the folder's own file: a file without commands it had not approved stays approved.
			await setFile(null);
			expect(await workspaces.saveFolderLayout(opening.workspace, "repo"), "saving the layout to the folder's file failed");
			const written = JSON.parse(new TextDecoder().decode(await api.forRoot(root.id).fileBytes(".verterm/layout.json"))) as { layout: FolderLayoutSpec };
			expect("direction" in written.layout && written.layout.direction === "row", `wrote ${JSON.stringify(written)}`);
			expect((await api.folderLayout(root.id)).trusted, "the user's own save was not approved");

			// Malformed: a cwd outside the folder is refused with a reason.
			await setFile(JSON.stringify({ layout: { tabs: [{ cwd: "../.." }] } }));
			const outside = await api.folderLayout(root.id);
			expect(outside.error?.includes("フォルダーの外"), `a cwd outside the folder gave ${JSON.stringify(outside.error)}`);

			// There but unreadable (.verterm is a plain file): reported. Windows reports this path as
			// missing (ENOENT, not ENOTDIR), so there it is only "no file". The save checks below hold
			// on any system here (a plain .verterm cannot be written into); they guard that a failed
			// read never turns into a save that writes a fresh file in its place.
			await api.smokeFolderLayout(null, false, true);
			const unreadable = await api.folderLayout(root.id);
			if (!isWindows) expect(unreadable.error?.includes("読めません"), `an unreadable layout file gave ${JSON.stringify(unreadable.error)}`);
			expect(!(await workspaces.saveFolderLayout(opening.workspace, "repo")), "saving over an unreadable layout file did not fail");
			const kept = new TextDecoder().decode(await api.forRoot(root.id).fileBytes(".verterm"));
			expect(kept === "not a folder", `the unreadable path was written over: ${JSON.stringify(kept)}`);
		} finally {
			for (const workspace of opened) workspaces.close(workspace);
			workspaces.switchTo(first);
			await api.smokeFolderLayout(null, true).catch(() => {});
		}
		return "the folder opens with its layout; its file's commands wait for approval, run in the right folders and are remembered until the file changes; folder commands run; the layout saves back (for the user and to the folder) with its commands; a cwd outside the folder is refused; an unreadable layout file is reported and not written over";
	});

	await check("agent-resume", async () => {
		// The hook's report is POSIX only (see src/bun/agent-hooks.ts).
		if (isWindows) return "skipped on Windows (the agent hook is a shell script)";
		if (!boot.config.session.restore || boot.config.session.resumeAgents !== "ask") return `skipped (session.restore ${boot.config.session.restore}, resumeAgents ${boot.config.session.resumeAgents}; the check needs the defaults)`;
		const id = "0b1c2d3e-aaaa-4bbb-8ccc-000011112222";
		const terminalsOf = (workspace: Workspace) => workspace.layout.views().filter((view): view is TerminalTab => view.kind === "terminal");
		const opened: Workspace[] = [];
		const open = (layout?: LayoutState) => {
			const { workspace } = workspaces.create(boot.root, layout);
			opened.push(workspace);
			return workspace;
		};
		const savedTab = (view: TerminalTab) => (view.state?.() ?? { kind: "terminal", cwd: null }) as Extract<TabState, { kind: "terminal" }>;
		const restoredWith = (resume: unknown): LayoutState => ({ type: "pane", tabs: [{ kind: "terminal", cwd: null, resume } as TabState], active: 0, focused: true });
		const barOf = (view: TerminalTab) => view.el.querySelector<HTMLElement>(".terminal-resume");
		try {
			// What the hook prints for Claude Code: the session, then the state. The tab keeps the session
			// while the agent runs, and drops it back at the prompt (the conversation is over).
			const live = terminalsOf(open())[0]!;
			await withTimeout(live.whenReady, 30_000, "terminal ready");
			live.send(`printf '\\033]7777;verterm-session;claude;${id}\\007\\033]7777;verterm-agent;claude;running;\\007'; sleep 2; printf '\\033]7777;verterm-agent;claude;exit;\\007'; sleep 4\r`);
			await until("the tab keeps the session", () =>
				savedTab(live).resume?.id === id && live.status?.agentSession?.agent === "claude" && live.status?.agentState?.state === "running" ? true : null,
			);
			// Quitting verTerm ends the agent (SessionEnd) before the layout is saved: the conversation stays until the prompt.
			await until("the agent's exit keeps the session", () => (live.status?.agentState === null && savedTab(live).resume?.id === id ? true : null));
			await until("dropped back at the prompt", () => (live.status?.agentSession === null && !savedTab(live).resume ? true : null), 15_000);

			// Restored with that session: a bar offers it; the button types the resume command.
			const restored = open(restoredWith({ agent: "claude", id }));
			const view = await until("a restored terminal", () => terminalsOf(restored)[0]);
			await withTimeout(view.whenReady, 30_000, "restored terminal ready");
			const bar = await until("the resume bar", () => barOf(view));
			await shot("agent-resume-bar");
			expect(bar.textContent?.includes("前回の Claude Code の会話"), `the bar says ${JSON.stringify(bar.textContent)}`);
			expect(savedTab(view).resume?.id === id, "a conversation not resumed yet must stay saved for the next launch");
			// A second copy of the same layout does not offer it again.
			const twice = open(restoredWith({ agent: "claude", id }));
			const other = await until("the second copy's terminal", () => terminalsOf(twice)[0]);
			await withTimeout(other.whenReady, 30_000, "second copy ready");
			await sleep(500);
			expect(!barOf(other), "a second copy of the layout offers the same conversation again");
			// Stand in for Claude Code (a shell function shadows the command), then resume.
			// It then runs as a process named claude, without a report of its hook: verTerm knows the session it resumed.
			view.send(`cp "$VERTERM_SMOKE_TRANSCRIPTS/conversation.jsonl" "$VERTERM_SMOKE_TRANSCRIPTS/${id}.jsonl"; ln -sf "$(command -v sleep)" "$VERTERM_SMOKE_TRANSCRIPTS/claude"; claude() { echo "RESUMED[$*]"; "$VERTERM_SMOKE_TRANSCRIPTS/claude" 40; }\r`);
			await sleep(500);
			bar.querySelector<HTMLButtonElement>(".banner > .link")!.click();
			await until("the resume command ran", () => (view.output().includes(`RESUMED[--resume ${id}]`) ? true : null));
			expect(!barOf(view) && !savedTab(view).resume, "the bar or the saved session stayed after resuming");
			await until("Claude Code runs", () => view.status?.agent === "claude", 15_000);
			expect(view.el.querySelector<HTMLElement>(".conversation-switch")?.hidden === false, "no switch while Claude Code runs");
			await until("the resumed conversation is known", () => view.status?.conversation, 15_000);

			// Dismissed: gone, and not kept. A session id that is more than a word, or another agent: no bar.
			const dismissed = open(restoredWith({ agent: "codex", id: "11111111-2222-4333-8444-555555555555" }));
			const third = await until("a third terminal", () => terminalsOf(dismissed)[0]);
			await withTimeout(third.whenReady, 30_000, "third terminal ready");
			const codexBar = await until("Codex's resume bar", () => barOf(third));
			expect(codexBar.textContent?.includes("前回の Codex の会話"), `the bar says ${JSON.stringify(codexBar.textContent)}`);
			codexBar.querySelector<HTMLButtonElement>(".terminal-resume .icon-btn")!.click();
			expect(!barOf(third) && !savedTab(third).resume, "the bar or the saved session stayed after dismissing");
			for (const bad of [{ agent: "claude", id: "x; rm -rf ~" }, { agent: "aider", id }]) {
				const workspace = open(restoredWith(bad));
				const tab = await until("a terminal", () => terminalsOf(workspace)[0]);
				await withTimeout(tab.whenReady, 30_000, "terminal ready");
				await sleep(300);
				expect(!barOf(tab) && !savedTab(tab).resume, `offered ${JSON.stringify(bad)}`);
			}
			// A folder's own layout (reopened later, when the conversation is long over) does not keep it.
			const stripped = JSON.stringify(withoutResume({ type: "split", direction: "row", ratio: 0.5, a: restoredWith({ agent: "claude", id }), b: restoredWith(null) }));
			expect(!stripped.includes(id), `a folder's layout keeps the session: ${stripped}`);
		} finally {
			for (const workspace of opened) workspaces.close(workspace);
			workspaces.switchTo(first);
		}
		return "the hook's session is kept while the agent runs and dropped at the prompt; a restored tab offers it once (bar, resume command typed, its conversation known before anything is sent), can be dismissed, and ignores bad ids and other agents; a folder's layout drops it";
	});

	await check("scrollback", async () => {
		// Terminal text kept between launches (session.restoreScrollback). This run
		// keeps it in a scratch folder of its own, never in ~/.verterm.
		const session = boot.config.session;
		const before = { restoreScrollback: session.restoreScrollback, scrollbackLines: session.scrollbackLines };
		const setOption = async (on: boolean, lines = before.scrollbackLines) => {
			session.restoreScrollback = on;
			session.scrollbackLines = lines;
			await api.saveConfig(boot.config);
		};
		const terminalsOf = (workspace: Workspace) => workspace.layout.views().filter((view): view is TerminalTab => view.kind === "terminal");
		const printLines = (tag: string, count: number) =>
			isWindows ? `1..${count} | % { "${tag}_$_" }\r` : `for i in $(seq 1 ${count}); do echo ${tag}_$i; done\r`;
		const savedText = async (id: string) => (await api.scrollback(id)).text;
		const opened: Workspace[] = [];
		const restore = (state: ReturnType<Workspace["layout"]["serialize"]>) => {
			const copy = workspaces.create(boot.root, state).workspace;
			opened.push(copy);
			return copy;
		};
		const wide = `日本語_${marker}`;
		try {
			expect(!before.restoreScrollback, "terminal text is kept by default");
			// Off: nothing is written, and nothing comes back.
			const source = workspaces.create(boot.root).workspace;
			opened.push(source);
			source.layout.split("row");
			await sleep(300);
			const [left, right] = terminalsOf(source);
			expect(left && right, `expected two terminals side by side, got ${terminalsOf(source).length}`);
			await Promise.all([left, right].map((view) => withTimeout(view.whenReady, 30_000, "terminal ready")));
			left.send(printLines("LEFT", 150));
			left.send(`echo ${wide}\r`);
			right.send(`echo RIGHT_ONLY_${marker}\r`);
			await until("left output", () => left.output().includes(wide) && left.historyText()?.includes(wide), 20_000);
			await until("right output", () => right.historyText()?.includes(`RIGHT_ONLY_${marker}`), 20_000);
			expect((await left.saveScrollback()) === false, "a terminal's text was saved with the option off");
			expect((await api.saveScrollback(left.scrollbackId, "secret")).saved === false, "the server kept text with the option off");

			// On, with a cap of 100 lines.
			await setOption(true, 100);
			expect((await savedText(left.scrollbackId)) === null, "text sent while the option was off was kept");
			expect((await left.saveScrollback()) && (await right.saveScrollback()), "the terminals' text was not saved");
			const kept = (await savedText(left.scrollbackId)) ?? "";
			const keptLines = kept.split("\n");
			expect(keptLines.length <= 100, `kept ${keptLines.length} lines with a cap of 100`);
			expect(kept.includes("LEFT_150") && !keptLines.includes("LEFT_1"), `the cap did not keep the last lines: ${JSON.stringify(keptLines.slice(0, 3))}`);
			// Owner-only: the folder 0700, each file 0600 (Windows has no such bits).
			const stored = await api.smokeScrollback();
			const leftFile = stored.files.find((file) => file.id === left.scrollbackId);
			expect(leftFile, `no file for the saved terminal: ${JSON.stringify(stored)}`);
			expect(isWindows || (stored.dirMode === 0o700 && leftFile.mode === 0o600), `kept text is readable by others: folder ${stored.dirMode?.toString(8)}, file ${leftFile.mode.toString(8)}`);
			expect(kept.includes(wide), `wide characters did not survive: ${JSON.stringify(keptLines.find((line) => line.includes(marker)))}`);
			expect(!(await savedText(right.scrollbackId))?.includes("LEFT_150"), "one terminal's text was saved under another's id");
			// The server enforces the cap too, whatever the view sends.
			await api.saveScrollback(right.scrollbackId, Array.from({ length: 500 }, (_, i) => `SERVER_${i}`).join("\n"));
			const capped = ((await savedText(right.scrollbackId)) ?? "").split("\n");
			expect(capped.length === 100 && capped[99] === "SERVER_499", `the server kept ${capped.length} lines, last ${capped[capped.length - 1]}`);
			await right.saveScrollback();

			// Restoring the layout puts each terminal's text back in its own tab, between markers.
			const state = source.layout.serialize();
			const copy = restore(state);
			await sleep(300);
			const [copyLeft, copyRight] = terminalsOf(copy);
			expect(copyLeft && copyRight, "the restored layout has no two terminals");
			// A tab starts when it is first shown (a small window may have put both in one pane).
			// Rows are joined without spaces: a marker line wider than a narrow pane
			// is wrapped, and the space at a row's end is trimmed.
			const history = (view: TerminalTab) => (view.historyText() ?? "").replace(/\s+/g, "");
			await until("restored text", () => {
				for (const view of [copyLeft, copyRight]) if (!history(view)) copy.layout.revealView(view);
				return history(copyLeft).includes("LEFT_150") && history(copyRight).includes(`RIGHT_ONLY_${marker}`);
			}, 20_000).catch((error: Error) => {
				const rows = (view: TerminalTab) => JSON.stringify((view.historyText() ?? "(not started)").split("\n").slice(0, 4));
				throw new Error(`${error.message}; left ${rows(copyLeft)}, right ${rows(copyRight)}`);
			});
			const leftHistory = history(copyLeft);
			const rightHistory = history(copyRight);
			expect(!leftHistory.includes("RIGHT_ONLY") && !rightHistory.includes("LEFT_150"), "restored text went to the wrong tab");
			expect(/──前回のセッション（.*に保存）──/.test(leftHistory) && leftHistory.includes("──ここまで前回のセッション──"), `the restored text has no marker lines: ${JSON.stringify((copyLeft.historyText() ?? "").split("\n").slice(0, 3))} ... ${JSON.stringify((copyLeft.historyText() ?? "").split("\n").slice(-4))}`);
			expect(copyLeft.historyText()?.includes(wide), "wide characters were not restored as they were");
			// A second copy of the same tab keeps its own text under a new id.
			expect(copyLeft.scrollbackId !== left.scrollbackId, "two open tabs share one saved text");
			workspaces.switchTo(copy);
			await shot("terminal-scrollback-restored");

			// Closing a tab drops its saved text.
			source.layout.closeView(left);
			let deleted = false;
			for (let tries = 0; tries < 20 && !deleted; tries++) {
				await sleep(150);
				deleted = (await savedText(left.scrollbackId)) === null;
			}
			expect(deleted, "a closed tab's text is still kept");
			// At launch, the text of tabs the saved session no longer has is deleted.
			const stale = crypto.randomUUID().replaceAll("-", "");
			expect((await api.saveScrollback(stale, "left over")).saved, "could not keep text for a stale tab");
			const tidied = await api.smokeScrollback({
				version: 1,
				workspaces: [{ root: boot.root.path, layout: { type: "pane", tabs: [{ kind: "terminal", cwd: null, id: right.scrollbackId }], active: 0, focused: true } }],
				active: 0,
				sidebarWidth: null,
				panelWidth: null,
				sidebarHidden: false,
				panelHidden: false,
			});
			expect(tidied.files.map((file) => file.id).join() === right.scrollbackId, `the launch tidy-up kept ${JSON.stringify(tidied.files)}`);

			// Turning the option off deletes everything kept.
			expect(await savedText(right.scrollbackId), "the open tab's text is missing");
			await setOption(false);
			await setOption(true, 100);
			expect((await savedText(right.scrollbackId)) === null, "turning the option off did not delete the kept text");

			// Off: a restored layout shows no old text.
			await right.saveScrollback();
			await setOption(false);
			const plain = restore(source.layout.serialize());
			// Old text would be written before the shell is connected, i.e. before "ready".
			await sleep(300);
			for (const view of terminalsOf(plain)) {
				plain.layout.revealView(view);
				await withTimeout(view.whenReady, 30_000, "terminal ready");
			}
			const shown = terminalsOf(plain).map((view) => view.historyText() ?? "").join("\n");
			expect(!shown.includes("前回のセッション") && !shown.includes(`RIGHT_ONLY_${marker}`), "old text came back with the option off");
			return `capped at 100 lines (view and server); restored into the matching tabs with markers; "${wide}" intact; closing a tab and turning the option off delete the text; nothing kept or shown while off`;
		} finally {
			for (const workspace of opened) workspaces.close(workspace);
			await setOption(before.restoreScrollback, before.scrollbackLines);
			workspaces.switchTo(first);
		}
	});

	await check("tabs", async () => {
		// The viewer pane holds sample.md and sample.pdf at this point.
		const views = layout.views();
		const markdown = views.find((view) => view.path === "sample.md");
		const pdf = views.find((view) => view.path === "sample.pdf");
		expect(markdown && pdf, "expected sample.md and sample.pdf to be open");
		const before = layout.paneCount;
		layout.moveToSplit(pdf, "column");
		expect(layout.paneCount === before + 1, `moving a tab to a split gave ${layout.paneCount} panes`);
		expect(layout.visibleViews().includes(pdf) && layout.visibleViews().includes(markdown), "both tabs should be visible after the move");
		layout.moveNextTo(pdf, markdown);
		expect(layout.paneCount === before, `moving it back left ${layout.paneCount} panes`);
		const order = layout.views().filter((view) => view === pdf || view === markdown).map((view) => view.title);
		expect(order[0] === pdf.title, `tab order is ${order.join(", ")}`);
		expect(layout.activeView === pdf, "the moved tab should be in front");
		// The same with the pointer, as a user drags: onto the pane's right edge
		// (split), then back onto the other tab's left half (rejoin, in front of it).
		const tabEl = (title: string) => [...layout.el.querySelectorAll<HTMLElement>(".tab")].find((el) => el.querySelector(".tab-title")?.textContent === title)!;
		const drag = async (from: HTMLElement, x: number, y: number) => {
			const start = from.getBoundingClientRect();
			from.dispatchEvent(pointer("mousedown", start.left + 8, start.top + 8));
			window.dispatchEvent(pointer("mousemove", start.left + 30, start.top + 30));
			window.dispatchEvent(pointer("mousemove", x, y));
			const shown = !!document.querySelector(".drag-ghost") && !document.querySelector<HTMLElement>(".drag-marker")?.hidden;
			window.dispatchEvent(pointer("mouseup", x, y));
			await sleep(150);
			return shown;
		};
		const body = tabEl(pdf.title).closest(".pane")!.querySelector(".pane-body")!.getBoundingClientRect();
		const marked = await drag(tabEl(pdf.title), body.right - 12, body.top + body.height / 2);
		expect(marked, "dragging a tab shows no drop marker");
		expect(layout.paneCount === before + 1, `dropping a tab on a pane's edge gave ${layout.paneCount} panes`);
		expect(!document.querySelector(".drag-ghost, .drag-marker"), "the drag marker was left behind");
		const onto = tabEl(markdown.title).getBoundingClientRect();
		await drag(tabEl(pdf.title), onto.left + 6, onto.top + onto.height / 2);
		const dragged = layout.views().filter((view) => view === pdf || view === markdown).map((view) => view.title);
		expect(layout.paneCount === before && dragged[0] === pdf.title, `dropping it back on a tab gave ${layout.paneCount} panes, order ${dragged.join(", ")}`);
		// Released outside the window (no mouseup arrives): the next move without the button, or
		// the window losing the pointer, ends the drag and drops nothing.
		const released = (end: () => void) => {
			const from = tabEl(pdf.title).getBoundingClientRect();
			tabEl(pdf.title).dispatchEvent(pointer("mousedown", from.left + 8, from.top + 8));
			window.dispatchEvent(pointer("mousemove", body.right - 12, body.top + body.height / 2));
			end();
			const left = !!document.querySelector(".drag-ghost, .drag-marker") || document.body.classList.contains("drag-active");
			window.dispatchEvent(pointer("mouseup", body.right - 12, body.top + body.height / 2));
			return left;
		};
		const movedWithoutButton = () => window.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: body.right - 12, clientY: body.top + 20, buttons: 0 }));
		expect(!released(movedWithoutButton) && !released(() => window.dispatchEvent(new Event("blur"))), "a tab drag released outside the window left its marker");
		expect(layout.paneCount === before, `a tab drag released outside the window split the pane (${layout.paneCount} panes)`);
		// The same for a resizer: it stops following the pointer.
		const resizer = document.getElementById("sidebar-resizer")!;
		const sidebarBox = document.getElementById("sidebar")!;
		const widthBefore = sidebarBox.style.width;
		const edge = resizer.getBoundingClientRect();
		/** Drag the resizer a little, end it with `end`, then move again: whether it stopped there. */
		const resizerEnds = (how: string, end: () => void) => {
			resizer.dispatchEvent(pointer("mousedown", edge.left, edge.top + 100));
			window.dispatchEvent(pointer("mousemove", edge.left + 20, edge.top + 100));
			const resizing = document.body.classList.contains("resizing");
			end();
			const stopped = !document.body.classList.contains("resizing");
			const widthAfter = sidebarBox.getBoundingClientRect().width;
			window.dispatchEvent(pointer("mousemove", edge.left + 80, edge.top + 100)); // no longer listened to
			const followed = sidebarBox.getBoundingClientRect().width !== widthAfter;
			window.dispatchEvent(pointer("mouseup", edge.left + 80, edge.top + 100));
			sidebarBox.style.width = widthBefore;
			expect(resizing && stopped && !followed, `a resizer ${how} ${!resizing ? "never started" : !stopped ? "kept resizing" : "still followed the pointer"}`);
		};
		resizerEnds("released outside the window", () =>
			window.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: edge.left + 40, clientY: edge.top + 100, buttons: 0 })),
		);
		resizerEnds("whose window lost the pointer", () => window.dispatchEvent(new Event("blur")));
		// Split panes sit on whole pixels, so the divider between them is one crisp line.
		const offGrid = [...layout.el.querySelectorAll<HTMLElement>(".pane")].filter((pane) => {
			const rect = pane.getBoundingClientRect();
			return Math.abs(rect.left - Math.round(rect.left)) > 0.01 || Math.abs(rect.top - Math.round(rect.top)) > 0.01;
		});
		expect(offGrid.length === 0, `${offGrid.length} pane(s) start between pixels`);
		// A strip too narrow for its tabs fades at the cut-off end instead of ending abruptly.
		const strip = tabEl(pdf.title).parentElement!;
		const fits = () => strip.scrollWidth <= strip.clientWidth + 1;
		strip.style.maxWidth = "70px";
		await until("overflowing tab strip is marked", () => strip.classList.contains("more-right"), 3000);
		strip.style.maxWidth = "";
		await until("the mark follows the strip's real width again", () => strip.classList.contains("more-right") === !fits(), 3000);
		// The pane's own button opens a browser as a new tab of that pane.
		const tabsBefore = layout.tabCount;
		strip.closest(".pane")!.querySelector<HTMLElement>('.pane-actions [title="新しいブラウザーのタブ"]')!.click();
		expect(layout.activeView?.kind === "browser" && layout.tabCount === tabsBefore + 1 && layout.paneCount === before, "the browser button did not open a browser tab in its pane");
		closeFront();
		return `moved ${pdf.title} into its own split and back before ${markdown.title}, by command and by dragging; drags released outside the window (tab, resizer, lost focus) dropped nothing; ${layout.paneCount} panes`;
	});

	await check("copy-wrapped", async () => {
		// A line the terminal wrapped at its edge is copied as one line; the program's own line breaks stay.
		const host = document.createElement("div");
		Object.assign(host.style, { position: "fixed", left: "0", top: "0", width: "400px", height: "240px" });
		document.body.append(host);
		// A WASM instance of its own, as the app's terminals have: what a freed terminal leaves in a shared one shows up in the next (0.4.0).
		const testTerm = new Terminal({ cols: 10, rows: 8, scrollback: 1_000_000, ghostty: await Ghostty.load() });
		try {
			testTerm.open(host);
			const copied = (text: string, rows: number, from = 0) => {
				testTerm.write(new TextEncoder().encode(`\x1b[2J\x1b[H${text}`));
				const top = testTerm.getScrollbackLength();
				const selection = (testTerm as unknown as { selectionManager: { selectionStart: object; selectionEnd: object } }).selectionManager;
				selection.selectionStart = { col: from, absoluteRow: top };
				selection.selectionEnd = { col: 9, absoluteRow: top + rows - 1 };
				return selectedText(testTerm);
			};
			// [printed, how many rows it takes, copied]
			const cases: [string, number, string][] = [
				["https://example.com/abc", 3, "https://example.com/abc"],
				["one\r\ntwo", 2, "one\ntwo"],
				["0123456789\r\nnext", 2, "0123456789\nnext"], // fills the row, but does not wrap
				["git commit -m x", 2, "git commit -m x"],
				["ls -a -l  | wc", 2, "ls -a -l  | wc"], // the spaces are at the edge
				["あいうえお かき\r\n終", 3, "あいうえお かき\n終"],
				["123456789あ x", 2, "123456789あ x"], // the wide character does not fit in the last cell
			];
			for (const [printed, rows, expected] of cases) {
				const got = copied(printed, rows);
				expect(got === expected, `${JSON.stringify(printed)} was copied as ${JSON.stringify(got)}`);
			}
			const part = copied("ls        -l", 2, 8);
			expect(part === "  -l", `from the middle of the spaces at the edge, ${JSON.stringify(part)} was copied`);
		} finally {
			testTerm.dispose();
			host.remove();
		}
		return "a wrapped line is copied as one (spaces at the edge and wide characters kept), and line breaks stay";
	});

	await check("terminal-find-fallback", async () => {
		// The terminal's find reads rows from ghostty-web's internals and compares a
		// few with the public API (#83). When they differ, that terminal goes back
		// to the public API for good, and the others are not affected.
		await init();
		const host = document.createElement("div");
		Object.assign(host.style, { position: "fixed", left: "0", top: "0", width: "400px", height: "240px" });
		document.body.append(host);
		const testTerm = new Terminal({ cols: 40, rows: 10, scrollback: 1_000_000 });
		try {
			testTerm.open(host);
			testTerm.write(new TextEncoder().encode(Array.from({ length: 300 }, (_, i) => `Row ${i} 全角 ΑΣ\r\n`).join("")));
			const fast = readRows(testTerm);
			expect(fast.fast, "a fresh terminal was not read through ghostty-web's WASM terminal");
			expect(fast.texts[0] === "row 0 全角 ασ", `the first row read as ${JSON.stringify(fast.texts[0])}`);
			// Internals that cannot be used (a function missing): the public API this
			// time only. The terminal is seen through a stand-in whose WASM terminal
			// hides one function while `hide` is on; its buffer is the real one.
			let hide: "missing" | "throws" | false = "missing";
			const realWasm = (testTerm as unknown as { wasmTerm: object }).wasmTerm;
			const wasmView = new Proxy(realWasm, {
				get(target, key) {
					const value: unknown = Reflect.get(target, key);
					if (key === "exports" && hide === "missing") return { ...(value as object), ghostty_terminal_get_scrollback_line: undefined };
					if (key === "exports" && hide === "throws")
						return {
							...(value as object),
							ghostty_terminal_get_scrollback_line: () => {
								throw new RangeError("stand-in for a WASM trap");
							},
						};
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			const standIn = { buffer: testTerm.buffer, cols: testTerm.cols, rows: testTerm.rows, wasmTerm: wasmView } as unknown as Terminal;
			const missing = readRows(standIn);
			expect(!missing.fast && missing.texts.join("\n") === fast.texts.join("\n"), "without the internals, the public API did not give the same text");
			hide = "throws";
			const thrown = readRows(standIn);
			expect(!thrown.fast && thrown.texts.join("\n") === fast.texts.join("\n"), "when the internals threw, the public API did not give the same text");
			hide = false;
			expect(readRows(standIn).fast, "a read without the internals switched the terminal to the public API for good");
			// Stand in for a ghostty-web whose public API reads the first row differently.
			const buffer = testTerm.buffer.active;
			const getLine = buffer.getLine.bind(buffer);
			const changed = { length: 3, getCell: (x: number) => ({ getChars: () => "abc"[x] ?? "", getWidth: () => 1 }) };
			buffer.getLine = ((y: number) => (y === 0 ? changed : getLine(y))) as typeof buffer.getLine;
			const fallback = readRows(testTerm);
			expect(!fallback.fast, "a different text from the public API did not switch to it");
			expect(fallback.texts[0] === "abc" && fallback.texts[150] === fast.texts[150], "the rows read through the public API are not its text");
			buffer.getLine = getLine;
			expect(!readRows(testTerm).fast, "the switch to the public API did not stay");
			terminal.send(isWindows ? `echo "tfb$(6*7)"\r` : `echo tfb$((6*7))\r`);
			await until("output in the app's terminal", () => terminal.output().includes("tfb42"), 15_000);
			await terminal.finder.search("tfb42");
			const appReader = terminal.finder.reader();
			terminal.finder.close();
			expect(appReader === "wasm", `the switch in one terminal affected the others (the app's terminal was read through ${appReader})`);
		} finally {
			testTerm.dispose();
			host.remove();
		}
		return "without the internals, or when they throw, one read goes through the public API with the same text; a terminal whose public API reads a row differently is read through it from then on; other terminals keep the fast reading";
	});

	await check("terminal-backlog", async () => {
		// A view that stops reading (its page stopped or hung) does not make the
		// server keep output without bound: past the limit, output is dropped,
		// and once the view reads again the terminal says how much (#83).
		workspaces.switchTo(first);
		layout.revealView(terminal);
		const before = terminal.droppedReports().length;
		const seenStatuses = new Set(terminal.statusReports());
		// After the output, the shell, which is in the root, reports the root and
		// then docs/ as its directory (OSC 7, or OSC 9;9 on Windows): a status
		// message with docs/ is sent while output is dropped, and only then.
		const docs = `${boot.root.path}/docs`;
		const where = [boot.root.path, docs];
		const report = where
			.map((path) => (isWindows ? `Write-Host -NoNewline "$([char]27)]9;9;${path}$([char]7)"` : `printf '\\033]7;%s\\007' '${new URL(`file://localhost${path}`).href}'`))
			.join("; ");
		// The shell leaves this file once the output is all written: the file API
		// sees it, which the dropped output cannot show.
		const done = "smoke-backlog-done";
		const marker = `${boot.root.path}/${done}`;
		terminal.holdOutput(true, 64 * 1024);
		try {
			// About 170 KB: well past the 64 KB kept.
			terminal.send(
				isWindows
					? `Set-Location -LiteralPath '${boot.root.path}'; 1..30000; ${report}; Set-Content -LiteralPath '${marker}' -Value done\r`
					: `cd '${boot.root.path}'; seq 1 30000; ${report}; echo done > '${marker}'\r`,
			);
			await until("the command to finish while its output is held", () => files.stat(done).then(() => true, () => false), 60_000);
		} finally {
			terminal.holdOutput(false);
			await files.fs({ op: "trash", path: done }).catch(() => {});
		}
		await until("the report of dropped output", () => terminal.droppedReports().length > before, 15_000);
		terminal.send(isWindows ? `echo "tbafter$(6*7)"\r` : `echo tbafter$((6*7))\r`);
		await until("output after the gap", () => terminal.output().includes("tbafter42"), 30_000);
		// The notice is in the terminal's buffer (read by the terminal's find, scrollback included).
		// Find matches within one row, so the words looked for are short enough not to wrap in a narrow pane.
		const noticed = await terminal.finder.search("表示が");
		terminal.finder.close();
		const onScreen = terminal.screenText().split("\n").filter((line) => line.includes("[verTerm]")).join(" | ");
		const reports = terminal.droppedReports().slice(before);
		expect(reports.length === 1, `the gap was reported ${reports.length} times (expected once)`);
		expect(reports[0]! > 0, "the report says nothing was dropped");
		expect(noticed === 1, `the notice is in the terminal ${noticed} times (expected once); on screen: ${onScreen || "none"}`);
		// Messages are never dropped: the status sent while output was dropped arrived.
		const slash = (path: string | null | undefined) => path?.replace(/\\/g, "/").replace(/\/$/, "");
		const statuses = terminal.statusReports().filter((status) => !seenStatuses.has(status));
		expect(
			statuses.some((status) => slash(status.cwdPath) === slash(docs)),
			`the status sent while output was dropped did not arrive (cwd ${statuses.map((status) => status.cwdPath).join(", ") || "never reported"})`,
		);
		return `with the view not reading and 64 KB kept, the command finished (its file appeared), ${Math.round(reports[0]! / 1024)} KB of its output was dropped and reported once, in the terminal, where the gap is; the status sent meanwhile arrived; output after it arrives as usual`;
	});

	await check("terminal-interrupt", async () => {
		// A program printing faster than the view draws: Ctrl+C must stop it at once, not after
		// everything already printed has been drawn (the server keeps what the view has not
		// taken yet and drops it on the interrupt, as the tty itself does).
		if (isWindows) return "skipped on Windows (ConPTY: the terminal's mode cannot be read)";
		// First an output that ends, larger than what the server sends without hearing back
		// (2 MB): it arrives to its end only if the view keeps saying how much it has written.
		terminal.send("seq 1 400000; echo seq-''done\r");
		await until("an output of 2.7 MB arrives to its end", () => terminal.output().includes("seq-done"), 30_000);
		let took = 0;
		terminal.send("yes verterm-flood-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\r");
		try {
			await sleep(2000);
			const interrupted = performance.now();
			terminal.send("\x03");
			terminal.send("echo flood-''over\r");
			await until("the prompt is back after Ctrl+C", () => terminal.output().includes("flood-over"), 10_000);
			took = Math.round(performance.now() - interrupted);
		} finally {
			// Also when the check fails: a flood left running would take the checks after it down too.
			terminal.send("\x03");
			terminal.send("clear\r");
		}
		// Without the limit on what is in flight, everything already printed was drawn first: seconds.
		expect(took < 2500, `Ctrl+C took ${took} ms to stop a flood of output`);
		return `Ctrl+C stopped a flood of output in ${took} ms`;
	});

	await check("terminal-links", async () => {
		const cwd = boot.root.path;
		const hit = await workspaces.resolveTerminalPath(first, cwd, "docs/notes.md");
		const dotted = await workspaces.resolveTerminalPath(first, `${cwd}/docs`, "../hello.py");
		const missing = await workspaces.resolveTerminalPath(first, cwd, "docs/nope.md");
		const outside = await workspaces.resolveTerminalPath(first, cwd, "../package.json");
		expect(hit === "docs/notes.md" && dotted === "hello.py", `resolved ${hit} and ${dotted}`);
		expect(missing === null && outside === null, `a missing or outside path resolved (${missing}, ${outside})`);
		const folder = await workspaces.resolveTerminalPath(first, cwd, "docs/");
		expect(folder === null, `a folder, which has nothing to open in a tab, is a link (${folder})`);
		const { parsePathToken, registerPathLinks } = await import("./terminal-links");
		const parsed = parsePathToken("src/a.ts:12:3");
		expect(parsed.path === "src/a.ts" && parsed.line === 12 && parsed.column === 3, JSON.stringify(parsed));
		// Windows spelling: backslashes, and a drive letter that is not a line number.
		const backslashed = await workspaces.resolveTerminalPath(first, cwd, "docs\\notes.md");
		expect(backslashed === "docs/notes.md", `"docs\\notes.md" resolved to ${backslashed}`);
		const drive = parsePathToken("D:\\a\\b.ts:7");
		expect(drive.path === "D:\\a\\b.ts" && drive.line === 7, JSON.stringify(drive));
		// Where a link is on its row, in cells: after wide characters, tabs and gaps the cursor jumped
		// over, and for names in Japanese, with or without a space before the next word.
		const host = document.createElement("div");
		Object.assign(host.style, { position: "fixed", left: "0", top: "0", width: "800px", height: "240px" });
		document.body.append(host);
		const testTerm = new Terminal({ cols: 80, rows: 10 });
		try {
			testTerm.open(host);
			const exists = new Set(["src/app.ts", "docs/設計メモ.md"]);
			let provide: Parameters<Terminal["registerLinkProvider"]>[0] | null = null;
			const seen = { buffer: testTerm.buffer, registerLinkProvider: (provider: typeof provide) => (provide = provider) } as unknown as Terminal;
			registerPathLinks(seen, { resolve: async (text) => (exists.has(text) ? text : null), open: () => {} });
			const rows: [output: string, links: string][] = [
				["see src/app.ts:12:3 now", "src/app.ts:12:3 at 4-18"],
				["変更したファイルは src/app.ts:12:3 です", "src/app.ts:12:3 at 19-33"],
				["変更したsrc/app.tsを見る", "src/app.ts at 8-17"],
				["error: src/app.ts", "src/app.ts at 7-16"],
				["\tsrc/app.ts", "src/app.ts at 8-17"],
				["see\x1b[2Csrc/app.ts", "src/app.ts at 5-14"],
				["書いた: docs/設計メモ.md:4 を確認", "docs/設計メモ.md:4 at 8-25"],
				["「docs/設計メモ.md」", "docs/設計メモ.md at 2-17"],
				["docs/設計メモ.mdを更新", "docs/設計メモ.md at 0-15"],
				["http://localhost:80/src/app.ts", ""],
			];
			testTerm.write(rows.map(([output]) => output).join("\r\n"));
			for (const [y, [output, wanted]] of rows.entries()) {
				const links = await new Promise<{ text: string; range: { start: { x: number }; end: { x: number } } }[] | undefined>((done) => provide!.provideLinks(y, done));
				const got = (links ?? []).map((link) => `${link.text} at ${link.range.start.x}-${link.range.end.x}`).join(", ");
				expect(got === wanted, `links on the row ${JSON.stringify(output)}: "${got}", expected "${wanted}"`);
			}
		} finally {
			testTerm.dispose();
			host.remove();
		}
		return "paths in output resolve against the shell's directory; missing and outside paths and folders are not links; a link covers its path's own cells after Japanese, tabs and gaps, and names in Japanese are links";
	});

	await check("explorer", async () => {
		await open("docs/notes.md");
		const selected = await until("tree follows the open file", () =>
			first.explorer.el.querySelector<HTMLElement>(".tree-row.selected[title='docs/notes.md']"),
		);
		first.explorer.el.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp" }));
		const moved = first.explorer.el.querySelector<HTMLElement>(".tree-row.selected")?.title;
		expect(moved && moved !== selected.title, "arrow keys do not move the selection");
		// The selection stays where the arrows put it while the app goes on reporting (a terminal's
		// status, the window's focus): it used to snap back to the file in front on each of those.
		window.dispatchEvent(new Event("focus"));
		await sleep(100);
		const kept = first.explorer.el.querySelector<HTMLElement>(".tree-row.selected")?.title;
		expect(kept === moved, `the tree's selection went from ${moved} back to ${kept} without the tab in front changing`);

		// Screen readers: a tree of items with level, open state and selection, and
		// the focused tree points at the selected row. Moving the selection only
		// re-marks rows; it does not redraw them.
		const tree = first.explorer.el;
		const now = tree.querySelector<HTMLElement>(".tree-row.selected")!;
		expect(tree.getAttribute("role") === "tree", "the file tree has no tree role");
		expect(now.getAttribute("role") === "treeitem" && now.getAttribute("aria-selected") === "true", "the selected row is not a selected treeitem");
		expect(tree.getAttribute("aria-activedescendant") === now.id, "aria-activedescendant does not follow the selection");
		expect(selected.isConnected && selected.getAttribute("aria-selected") === "false", "moving the selection redrew the rows");
		const docs = tree.querySelector<HTMLElement>(".tree-row.dir[title='docs']");
		expect(docs?.getAttribute("aria-expanded") === "true" && docs.getAttribute("aria-level") === "1", "the open docs folder does not say it is expanded at level 1");
		expect(selected.getAttribute("aria-level") === "2", "a file in docs/ is not at level 2");

		// The context menu opens from the keyboard too (ContextMenu key, Shift+F10).
		// Those keys reach the tree only while it has the keyboard; the menu gives
		// the keyboard back to where it was on close, and a terminal left focused by
		// an earlier check would take the front again and clear the tree's selection.
		tree.focus();
		for (const init of [{ key: "ContextMenu" }, { key: "F10", shiftKey: true }]) {
			tree.dispatchEvent(new KeyboardEvent("keydown", init));
			const menu = document.querySelector(".menu");
			expect(menu?.textContent?.includes("名前の変更"), `${init.key} did not open the row's menu`);
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
			await until("menu closes", () => !document.querySelector(".menu"), 3000);
		}
		closeFront();
		return `opening docs/notes.md expanded and selected it; ArrowUp moved to "${moved}" without redrawing; tree roles and aria-activedescendant follow; ContextMenu and Shift+F10 open the menu`;
	});

	await check("edit", async () => {
		expect(await first.explorer.apply({ op: "create-file", path: "smoke-edit.md" }), "could not create smoke-edit.md");
		const view = (await open("smoke-edit.md")) as MarkdownTab;
		view.setMode("source");
		const text = `---\ntitle: smoke\n---\n# Smoke edit\n\n${marker} was written by the editor.\n`;
		view.setText(text);
		// A long line must scroll inside the editor, not push it over the next pane.
		view.setText(`${"long line ".repeat(60)}\n`);
		await sleep(50);
		const pane = view.el.getBoundingClientRect();
		const editor = view.el.querySelector<HTMLElement>(".cm-editor")!.getBoundingClientRect();
		expect(editor.width > 0 && editor.right <= pane.right + 1, `editor (right ${editor.right}) overflows its pane (right ${pane.right})`);
		view.setText(text);
		const isDirty = () => view.dirty === true;
		expect(isDirty(), "editing did not mark the tab as unsaved");
		expect(layout.el.querySelector(".tab-dirty"), "unsaved mark is not shown on the tab");
		await view.save?.();
		expect(!isDirty(), "saving did not clear the unsaved state");
		const onDisk = new TextDecoder().decode(await files.fileBytes("smoke-edit.md"));
		expect(onDisk === text, `file on disk differs: ${JSON.stringify(onDisk.slice(0, 80))}`);
		// The editor's own find bar: counts, matches the case on request, replaces, and goes with Esc.
		view.find?.();
		const bar = await until("the editor's find bar", () => view.el.querySelector<HTMLElement>(".editor-find"));
		const [findBox, replaceBox] = bar.querySelectorAll<HTMLInputElement>(".editor-find-input");
		expect(document.activeElement === findBox, "the keyboard is not in the find box");
		const typeInto = (input: HTMLInputElement, value: string) => {
			input.value = value;
			input.dispatchEvent(new Event("input"));
		};
		const counted = (value: string) => until(`the find bar says ${value}`, () => bar.querySelector(".find-count")?.textContent === value, 3000);
		typeInto(findBox!, "SMOKE");
		await counted("2 件");
		const caseButton = [...bar.querySelectorAll<HTMLButtonElement>(".toggle")][0]!;
		caseButton.click();
		await counted("0 件");
		caseButton.click();
		await counted("2 件");
		typeInto(findBox!, "written");
		typeInto(replaceBox!, "saved");
		bar.querySelectorAll<HTMLButtonElement>(".btn")[1]!.click();
		await counted("0 件");
		expect(view.el.querySelector(".cm-content")?.textContent?.includes("was saved by the editor"), "replacing did not change the text");
		// A backslash is what it says ("\textbf" is no tab and "extbf"), in both boxes.
		typeInto(findBox!, "saved");
		typeInto(replaceBox!, "\\textbf");
		bar.querySelectorAll<HTMLButtonElement>(".btn")[1]!.click();
		await until("a backslash is put in as typed", () => view.el.querySelector(".cm-content")?.textContent?.includes("was \\textbf by the editor"), 3000);
		typeInto(findBox!, "\\textbf");
		await counted("1 件");
		findBox!.focus();
		findBox!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true, cancelable: true }));
		await until("Esc closes the find bar", () => !view.el.querySelector(".editor-find"));
		view.setText(text);
		await view.save?.();
		view.setMode("preview");
		expect(view.el.querySelector(".markdown-body h1")?.textContent === "Smoke edit", "preview did not follow the edit");
		expect(view.el.querySelector(".front-matter")?.textContent?.includes("title: smoke"), "front matter is not shown as metadata");

		// Something else (an agent) rewrites the file: the preview must follow by itself.
		await files.writeText("smoke-edit.md", text.replace("Smoke edit", "Changed outside"));
		await until("preview follows an outside change", () => view.el.querySelector(".markdown-body h1")?.textContent === "Changed outside", 15_000);
		await files.writeText("smoke-edit.md", text);
		await until("preview follows again", () => view.el.querySelector(".markdown-body h1")?.textContent === "Smoke edit", 15_000);

		// Conflicts. A save based on an old version of the file is refused...
		const readBack = async () => new TextDecoder().decode(await files.fileBytes("smoke-edit.md"));
		const editorText = () => view.el.querySelector(".cm-content")?.textContent ?? "";
		const notice = (words: string) => {
			const el = view.el.querySelector<HTMLElement>(".banner");
			return el && !el.hidden && el.textContent?.includes(words) ? el : null;
		};
		const stale = await files.writeText("smoke-edit.md", "x", 1).then(() => null, (error: unknown) => error);
		expect(stale instanceof ConflictError, `a save with a stale mtime was not refused (${String(stale)})`);
		expect((await readBack()) === text, "a refused save still wrote the file");
		// ...an outside change keeps the unsaved edits, and saving afterwards asks instead of overwriting it.
		view.setMode("source");
		view.setText(`${text}local\n`);
		await sleep(50);
		await files.writeText("smoke-edit.md", `${text}outside\n`);
		await until("outside-change notice", () => notice("未保存の編集があります"), 15_000);
		expect(editorText().includes("local"), "the unsaved edit was replaced by the file on disk");
		await view.save?.();
		expect(notice("保存できません"), "saving over an outside change did not ask first");
		// The banner's buttons stay on one line however narrow the pane is: the message wraps instead.
		// notice() returns the .banner itself, so the width narrows the whole bar.
		const conflictBanner = notice("保存できません")!;
		conflictBanner.style.width = "280px";
		const buttons = [...conflictBanner.querySelectorAll<HTMLButtonElement>("button")];
		expect(buttons.length > 0, "the conflict banner has no buttons");
		for (const button of buttons) {
			// Count the lines the label's text sits on, so the button's padding does not matter.
			const range = document.createRange();
			range.selectNodeContents(button);
			const lines = new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
			expect(lines === 1, `the banner button "${button.textContent}" wraps onto ${lines} lines`);
		}
		await shot("editor-banner-narrow");
		conflictBanner.style.width = "";
		expect((await readBack()) === `${text}outside\n`, "saving wrote over the outside change");
		expect(view.dirty === true, "the refused save cleared the unsaved state");
		const reloadButton = () =>
			[...view.el.querySelectorAll<HTMLButtonElement>(".banner button")].find((button) => button.textContent === "ディスクの内容を読み込む");
		reloadButton()?.click();
		await until("reloaded from disk", () => view.dirty === false && editorText().includes("outside"), 15_000);
		// A save that fails on a tab out of sight (its banner cannot be seen) also says so in a toast.
		const toastsAbout = () => [...document.querySelectorAll(".toast")].filter((el) => el.textContent?.includes("smoke-edit.md")).length;
		const toastsBefore = toastsAbout();
		await view.save?.(); // a clean save in front: no toast
		view.setText(`${text}behind\n`);
		await files.writeText("smoke-edit.md", `${text}outside behind\n`);
		await until("outside-change notice behind", () => notice("未保存の編集があります"), 15_000);
		view.el.style.display = "none"; // as when another tab is in front of it
		try {
			await view.save?.();
		} finally {
			view.el.style.display = "";
		}
		expect(toastsAbout() === toastsBefore + 1, "a save that failed out of sight was not told in a toast");
		expect((await readBack()) === `${text}outside behind\n`, "saving out of sight wrote over the outside change");
		reloadButton()?.click();
		await until("reloaded from disk behind", () => view.dirty === false && editorText().includes("outside behind"), 15_000);
		// Auto save: one queued before an outside change must not write over it.
		const autoSaveDelay = boot.config.editor.autoSaveDelay;
		boot.config.editor.autoSaveDelay = 400;
		try {
			view.setText(`${text}auto\n`);
			// Up to 15 s: a busy machine (other builds and smoke runs) delays the save.
			for (let tries = 0; tries < 100 && (await readBack()) !== `${text}auto\n`; tries++) await sleep(150);
			expect((await readBack()) === `${text}auto\n`, "auto save did not save");
			view.setText(`${text}auto local\n`);
			await files.writeText("smoke-edit.md", `${text}outside again\n`);
			await view.reload?.(); // what the watcher does when it sees the change
			await sleep(900);
			expect((await readBack()) === `${text}outside again\n`, "a queued auto save wrote over an outside change");
			expect(notice("未保存の編集があります"), "the outside change was not reported");
		} finally {
			boot.config.editor.autoSaveDelay = autoSaveDelay;
		}
		reloadButton()?.click();
		await until("reloaded from disk again", () => view.dirty === false, 15_000);
		await files.writeText("smoke-edit.md", text);
		await until("editor follows the restored file", () => !editorText().includes("outside"), 15_000);

		// An image path that is not valid percent-encoding must not stop the preview.
		view.setText(`# Percent\n\n<img src="50%.png" alt="half">\n`);
		view.setMode("preview");
		const percent = view.el.querySelector(".markdown-body h1")?.textContent;
		expect(percent === "Percent", `the preview was not drawn for "50%.png" (h1: ${percent})`);
		view.setMode("source");
		view.setText(text);
		expect(!view.dirty, "restoring the text left the tab unsaved");
		view.setMode("preview");

		// ...and if the file disappears, the tab says so and keeps the text,
		// also while the preview (which hides the editor) is showing.
		await files.fs({ op: "move", path: "smoke-edit.md", to: "smoke-moved.md" });
		const banner = await until("missing-file notice", () => {
			const el = view.el.querySelector<HTMLElement>(".banner");
			return el && !el.hidden ? el : null;
		}, 15_000);
		expect(banner.textContent?.includes("ありません"), `banner says "${banner.textContent}"`);
		expect(banner.getClientRects().length > 0, "the notice is hidden behind the preview");
		view.setMode("source");
		// Saving it now (by hand or by auto save) must not quietly bring it back under the old name.
		view.setText(`${text}after move\n`);
		await view.save?.();
		expect(!(await files.tree("")).some((entry) => entry.name === "smoke-edit.md"), "saving a moved file brought it back under its old name");
		const recreateButton = () => [...view.el.querySelectorAll<HTMLButtonElement>(".banner button")].find((button) => button.textContent === "作り直す");
		const recreate = recreateButton();
		expect(recreate, "the missing-file notice offers no way to save the file again");
		// "作り直す" writes it back, but never over a file that has appeared there meanwhile.
		await files.writeNew("smoke-edit.md", new Blob(["appeared\n"]));
		recreate.click();
		await until("recreating over a new file refused", () => notice("変更されています"), 15_000);
		expect((await readBack()) === "appeared\n", "recreating wrote over a file that appeared meanwhile");
		await files.fs({ op: "trash", path: "smoke-edit.md" });
		await view.reload?.();
		(await until("the missing-file notice again", recreateButton, 15_000)).click();
		// The file is on disk before the save's answer comes back and clears the mark: wait for both.
		await until("the file recreated", async () => (await readBack().catch(() => "")) === `${text}after move\n`, 15_000);
		await until("the recreated file no longer marked unsaved", () => !view.dirty, 15_000);
		view.setText(text);
		await view.save?.();
		await files.fs({ op: "trash", path: "smoke-moved.md" });
		closeFront();
		return `typed ${text.length} chars, saved, read back identical; preview followed outside changes; missing file reported, recreated only on request`;
	});

	await check("edit-bytes", async () => {
		// What the editor does not show must survive a save: Windows line breaks and a byte order mark.
		const bytesOf = (...parts: (string | number[])[]) => new Blob(parts.map((part) => (typeof part === "string" ? new TextEncoder().encode(part) : new Uint8Array(part))));
		const hex = async (path: string) => [...(await files.fileBytes(path))].map((byte) => byte.toString(16).padStart(2, "0")).join(" ");
		type TextTab = TabView & { setText(text: string): void; save(): Promise<void> };
		// A new file's answer carries its version, as a save's does: the editor's "作り直す" saves on from it.
		const made = await files.writeNew("smoke-crlf.txt", bytesOf([0xef, 0xbb, 0xbf], "one\r\ntwo\r\n"));
		expect(typeof made.mtimeMs === "number" && made.mtimeMs > 0, `a new file's answer has no version: ${JSON.stringify(made)}`);
		// A file made this way is listed at once (quick open and search read the list, which is kept for a few seconds).
		expect((await files.files()).includes("smoke-crlf.txt"), "a file just made is not in the list of files");
		const crlf = (await open("smoke-crlf.txt")) as TextTab;
		expect(crlf.dirty !== true, "a CRLF file opens as unsaved");
		crlf.setText("one\ntwo\nthree\n");
		await crlf.save();
		const saved = await hex("smoke-crlf.txt");
		expect(saved === "ef bb bf 6f 6e 65 0d 0a 74 77 6f 0d 0a 74 68 72 65 65 0d 0a", `saving a CRLF file with a byte order mark wrote: ${saved}`);
		closeFront();
		// Mixed line breaks: saved with "\n" (as before), and not taken for an edit when opened.
		await files.writeNew("smoke-mixed.txt", bytesOf("one\r\ntwo\nthree\r\n"));
		const mixed = (await open("smoke-mixed.txt")) as TextTab;
		await sleep(100);
		expect(mixed.dirty !== true, "a file with mixed line breaks opens as unsaved");
		closeFront();
		await files.fs({ op: "trash", path: "smoke-mixed.txt" });
		// A file in none of the encodings read (Latin-1 "café"): shown, with a warning that saving loses the bytes.
		await files.writeNew("smoke-latin1.txt", bytesOf("caf", [0xe9], "\n"));
		const latin = await open("smoke-latin1.txt");
		const warning = latin.el.querySelector<HTMLElement>(".banner");
		expect(warning && !warning.hidden && warning.textContent?.includes("読めない部分"), `no warning for a file that is not UTF-8, Shift_JIS or EUC-JP: "${warning?.textContent}"`);
		closeFront();
		await files.fs({ op: "trash", path: "smoke-crlf.txt" });
		await files.fs({ op: "trash", path: "smoke-latin1.txt" });
		return "CRLF and the byte order mark survive a save; an unreadable encoding is warned about";
	});

	await check("edit-reload", async () => {
		// A file open in the editor and rewritten by something else (an agent) stays at the line being
		// read, with the cursor and the selection on the same text: it used to jump to the top.
		const lines = Array.from({ length: 400 }, (_, index) => `line ${index + 1}`);
		await files.writeNew("smoke-long.txt", new Blob([`${lines.join("\n")}\n`]));
		try {
			const view = await open("smoke-long.txt");
			view.goToLine?.(200, 0, 4); // selects "line"
			const scroller = view.el.querySelector<HTMLElement>(".cm-scroller")!;
			/** The first line whose top is in view. */
			const topLine = () => [...scroller.querySelectorAll<HTMLElement>(".cm-line")].find((el) => el.getBoundingClientRect().top >= scroller.getBoundingClientRect().top)?.textContent;
			const cursorLine = () => scroller.querySelector(".cm-line.cm-activeLine")?.textContent;
			await until("line 200 on screen", () => scroller.scrollTop > 0 && cursorLine() === "line 200", 5000);
			await sleep(300);
			const [read, height] = [topLine(), scroller.scrollHeight];
			expect(read && read !== "line 1", `the view is at "${read}" after going to line 200`);
			// 30 lines more at the start, one less, and one changed at the end.
			const rewritten = [...Array.from({ length: 30 }, (_, index) => `new ${index + 1}`), ...lines.toSpliced(9, 1).map((line) => (line === "line 390" ? "line 390 changed" : line))];
			await files.writeText("smoke-long.txt", `${rewritten.join("\n")}\n`);
			await view.reload?.();
			await until("the longer file laid out", () => scroller.scrollHeight > height, 5000);
			await until("the view back at the same line", () => topLine() === read, 5000).catch(() => {});
			expect(topLine() === read, `the view went from "${read}" to "${topLine()}" when the file was rewritten`);
			expect(cursorLine() === "line 200", `the cursor went from "line 200" to "${cursorLine()}"`);
			expect(view.dirty !== true, "a file read again from disk is marked unsaved");
			// All of the change arrived, not only what is on screen.
			view.goToLine?.(419);
			await until("the last change", () => cursorLine() === "line 390 changed", 5000);
			closeFront();
			return `the view stayed at "${read}" and the cursor at line 200 while the file was rewritten around them`;
		} finally {
			await files.fs({ op: "trash", path: "smoke-long.txt" }).catch(() => {});
		}
	});

	await check("edit-indent", async () => {
		// Tab and Enter put in one level as the file writes it (CodeMirror's own is two spaces for every file).
		const cases: [string, string, string][] = [
			["def f(x):\n    if x:\n        return 1\n", "a.py", "    "],
			["function f() {\n\tif (x) {\n\t\ty();\n\t}\n}\n", "a.ts", "\t"],
			["a {\n  b: c;\n}\n", "a.css", "  "],
			["/**\n * one space is a comment's\n */\nif (x) {\n    y();\n}\n", "a.php", "    "],
			["a:\n    b\n    c\nd:\n    e\nf:\n\tg\n\th\n\ti\n", "mixed.py", "    "],
			["", "new.py", "    "],
			["", "new.ts", "  "],
		];
		for (const [text, name, level] of cases) {
			const got = indentOf(text, name);
			expect(got === level, `${JSON.stringify(text || name)} was read as indented with ${JSON.stringify(got)}`);
		}
		await files.writeNew("smoke-indent.py", new Blob([cases[0]![0]]));
		try {
			const view = await open("smoke-indent.py");
			view.goToLine?.(3);
			view.el.querySelector(".cm-content")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", code: "Tab", keyCode: 9, bubbles: true, cancelable: true }));
			await view.save?.();
			const saved = new TextDecoder().decode(await files.fileBytes("smoke-indent.py"));
			expect(saved.split("\n")[2] === "            return 1", `Tab made the line ${JSON.stringify(saved.split("\n")[2])}`);
			closeFront();
		} finally {
			await files.fs({ op: "trash", path: "smoke-indent.py" }).catch(() => {});
		}
		return "four spaces, tabs and two spaces told apart; Tab put four into a file indented with four";
	});

	await check("file-ops", async () => {
		const explorer = first.explorer;
		expect(await explorer.apply({ op: "create-dir", path: "smoke-dir" }), "create folder failed");
		expect(await explorer.apply({ op: "move", path: "smoke-edit.md", to: "smoke-dir/smoke-renamed.md" }), "move failed");
		const root = (await files.tree("")).map((entry) => entry.name);
		const inside = (await files.tree("smoke-dir")).map((entry) => entry.name);
		expect(root.includes("smoke-dir") && !root.includes("smoke-edit.md"), `root listing is wrong: ${root.join(", ")}`);
		expect(inside.includes("smoke-renamed.md"), `moved file is missing: ${inside.join(", ")}`);
		// Escaping the workspace must be refused by the server.
		const escaped = await files.fs({ op: "create-file", path: "../smoke-escape.txt" }).then(
			() => true,
			() => false,
		);
		expect(!escaped, "creating a file outside the workspace was allowed");
		const refused = (attempt: Promise<unknown>) => attempt.then(() => false, () => true);
		// ...and so must every other way out: reading, listing, writing, moving.
		expect(await refused(files.fileBytes("../package.json")), "a file outside the workspace was read");
		expect(await refused(files.tree("..")), "a folder outside the workspace was listed");
		expect(await refused(files.writeText("../smoke-escape.txt", "x")), "a file outside the workspace was written");
		expect(await refused(files.fs({ op: "move", path: "smoke-dir/smoke-renamed.md", to: "../smoke-escape.md" })), "a file was moved out of the workspace");
		expect((await files.tree("smoke-dir")).some((entry) => entry.name === "smoke-renamed.md"), "the refused move lost the file");
		// Nothing is overwritten, and nothing moves into itself or touches the root.
		const before = new TextDecoder().decode(await files.fileBytes("smoke-dir/smoke-renamed.md"));
		expect(await refused(files.fs({ op: "create-file", path: "smoke-dir/smoke-renamed.md" })), "creating over an existing file was allowed");
		expect(new TextDecoder().decode(await files.fileBytes("smoke-dir/smoke-renamed.md")) === before, "creating over an existing file emptied it");
		await files.fs({ op: "create-file", path: "smoke-other.md" });
		expect(await refused(files.fs({ op: "move", path: "smoke-other.md", to: "smoke-dir/smoke-renamed.md" })), "moving onto an existing file was allowed");
		expect(new TextDecoder().decode(await files.fileBytes("smoke-dir/smoke-renamed.md")) === before, "moving onto an existing file replaced it");
		await files.fs({ op: "trash", path: "smoke-other.md" });
		expect(await refused(files.fs({ op: "move", path: "smoke-dir", to: "smoke-dir/inner" })), "a folder was moved into itself");
		expect(await refused(files.fs({ op: "trash", path: "" })), "the workspace itself could be trashed");
		// A backslash is part of a file name outside Windows: such a file is saved, renamed and trashed like any other.
		if (!isWindows) {
			await files.fs({ op: "create-file", path: "smoke-back\\slash.md" });
			await files.writeText("smoke-back\\slash.md", "x", (await files.stat("smoke-back\\slash.md")).mtimeMs);
			await files.fs({ op: "move", path: "smoke-back\\slash.md", to: "smoke-back\\slash2.md" });
			expect(new TextDecoder().decode(await files.fileBytes("smoke-back\\slash2.md")) === "x", "a file with a backslash in its name was not saved and renamed");
			await files.fs({ op: "trash", path: "smoke-back\\slash2.md" });
		}
		// A trash that left the item where it was (the native call fails without a word) is told, not taken as done.
		await files.fs({ op: "create-file", path: "smoke-untrashable" });
		const trashError = await files.fs({ op: "trash", path: "smoke-untrashable" }).then(
			() => "",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		expect(trashError.includes("ゴミ箱に移動できませんでした"), `a trash that did nothing answered "${trashError || "ok"}"`);
		await files.fs({ op: "move", path: "smoke-untrashable", to: "smoke-untrashable.gone" });
		await files.fs({ op: "trash", path: "smoke-untrashable.gone" });
		// An operation the server does not know is refused, not answered "ok" for nothing done.
		expect(await refused(files.fs({ op: "copy", path: "smoke-dir" } as unknown as FsOperation)), "an unknown file operation was answered as done");
		// A failure of the system says in words what went wrong, not as "EISDIR: illegal operation...".
		const saveError = await files.writeText("smoke-dir", "x").then(
			() => "",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		expect(saveError !== "" && !/\bE[A-Z]+:/.test(saveError), `saving over a folder failed with: ${saveError || "(it succeeded)"}`);
		// A rename that only changes letter case (the same file on macOS and Windows).
		await files.fs({ op: "create-file", path: "smoke-case.md" });
		await files.fs({ op: "move", path: "smoke-case.md", to: "smoke-Case.md" });
		const cased = (await files.tree("")).map((entry) => entry.name);
		expect(cased.includes("smoke-Case.md") && !cased.includes("smoke-case.md"), `case-only rename left ${cased.filter((name) => /^smoke-case/i.test(name)).join(", ")}`);
		await files.fs({ op: "trash", path: "smoke-Case.md" });
		// Symbolic links (POSIX only: creating one on Windows needs developer
		// mode or admin rights, see docs/platforms.md). A link out of the
		// workspace is neither read nor written through; trashing or renaming a
		// link acts on the link, never on what it points to.
		let links = "symbolic links skipped on Windows";
		if (!isWindows) {
			const quoted = `'${boot.root.path.replace(/'/g, "'\\''")}'`;
			terminal.send(`(cd ${quoted} && ln -s ../package.json smoke-out.json && ln -s smoke-dir smoke-dirlink && ln -s smoke-dir/smoke-renamed.md smoke-filelink.md && ln -s .. smoke-outdir)\r`);
			const names = async () => (await files.tree("")).map((entry) => entry.name);
			for (const deadline = Date.now() + 10_000; ; ) {
				const now = await names();
				if (["smoke-out.json", "smoke-dirlink", "smoke-filelink.md", "smoke-outdir"].every((name) => now.includes(name))) break;
				expect(Date.now() < deadline, `links were not created: ${now.filter((name) => name.startsWith("smoke-")).join(", ")}`);
				await sleep(200);
			}
			expect(await refused(files.fileBytes("smoke-out.json")), "read through a link out of the workspace");
			expect(await refused(files.writeText("smoke-out.json", "x")), "wrote through a link out of the workspace");
			// A new file (a dropped one) under a folder link that leads out: refused, and nothing made there.
			expect(await refused(files.writeNew("smoke-outdir/smoke-escape-new.txt", new Blob(["x"]))), "wrote a new file under a folder link out of the workspace");
			// Printed by the shell, computed so the typed line never matches: 42 made, 0 not.
			terminal.send(`test -e ${quoted}/../smoke-escape-new.txt && echo escape-made-$((7*6)) || echo escape-made-$((0))\r`);
			const made = await until("checked outside the workspace", () => /escape-made-(42|0)\b/.exec(terminal.output())?.[1] ?? null, 10_000);
			expect(made === "0", "a refused new file was still made outside the workspace");
			await files.fs({ op: "trash", path: "smoke-outdir" });
			await files.fs({ op: "trash", path: "smoke-dirlink" });
			await files.fs({ op: "move", path: "smoke-filelink.md", to: "smoke-filelink2.md" });
			await files.fs({ op: "trash", path: "smoke-out.json" });
			const after = await names();
			const inside = (await files.tree("smoke-dir")).map((entry) => entry.name);
			expect(after.includes("smoke-dir") && inside.includes("smoke-renamed.md"), "trashing or renaming a link changed what it points to");
			expect(!after.includes("smoke-dirlink") && !after.includes("smoke-out.json"), `links were not trashed: ${after.join(", ")}`);
			expect(after.includes("smoke-filelink2.md") && !after.includes("smoke-filelink.md"), "the link was not renamed");
			expect(new TextDecoder().decode(await files.fileBytes("smoke-filelink2.md")) === before, "the renamed link does not point to the file any more");
			await files.fs({ op: "trash", path: "smoke-filelink2.md" });
			links = "links out are not followed, links are trashed and renamed themselves";
		}
		// The panel header has one button per kind, and no root label.
		for (const [id, placeholder] of [["btn-new-file", "create-file"], ["btn-new-folder", "create-dir"]] as const) {
			document.getElementById(id)!.click();
			const input = await until(`name field for ${placeholder}`, () => explorer.el.querySelector<HTMLInputElement>(".name-input"));
			await until("the name field has the keyboard", () => document.activeElement === input);
			input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
			await until("name field closes", () => !explorer.el.querySelector(".name-input"));
			expect(document.activeElement === explorer.el, `Escape in the name field left the keyboard on ${document.activeElement?.tagName}`);
		}
		expect(!document.getElementById("root-name"), "the root label is still in the panel header");
		// Naming a new file in the tree creates it, selects it and opens it.
		explorer.beginCreate("create-file", "");
		const nameField = await until("name field for a new file", () => explorer.el.querySelector<HTMLInputElement>(".name-input"));
		nameField.value = "smoke-made.md";
		nameField.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		await until("the new file opens", () => layout.activeView?.path === "smoke-made.md");
		// The name field is gone: the keyboard went somewhere (the tree, or the new file's editor), not nowhere.
		expect(document.activeElement !== document.body && document.activeElement !== null, "after naming a new file the keyboard was left nowhere");
		const made = explorer.el.querySelector<HTMLElement>(".tree-row.selected")?.title ?? "";
		expect(made.startsWith("smoke-made.md"), `the new file is not selected in the tree (selected: "${made}")`);
		const madeTab = layout.activeView!;
		// F2 renames it: it stays selected under the new name, and the keyboard is back in the tree.
		// Its open tab follows, in the same place, instead of telling that the file is gone.
		explorer.el.dispatchEvent(new KeyboardEvent("keydown", { key: "F2", bubbles: true }));
		const renameField = await until("name field for a rename", () => explorer.el.querySelector<HTMLInputElement>(".name-input"));
		await until("the rename field has the keyboard", () => document.activeElement === renameField);
		renameField.value = "smoke-made2.md";
		renameField.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		await until("the renamed file selected", () => (explorer.el.querySelector<HTMLElement>(".tree-row.selected")?.title ?? "").startsWith("smoke-made2.md"));
		expect(document.activeElement === explorer.el, `renaming left the keyboard on ${document.activeElement?.tagName}`);
		const paths = layout.views().map((view) => view.path);
		expect(layout.activeView?.path === "smoke-made2.md" && !paths.includes("smoke-made.md") && !layout.views().includes(madeTab), `after the rename the tabs are ${paths.filter(Boolean).join(", ")} (front: ${layout.activeView?.path})`);
		// With unsaved edits it is not moved (they would stay with the old name): the tree says to save first.
		const edited = layout.activeView as MarkdownTab;
		await until("the renamed tab loaded", () => edited.el.querySelector(".cm-content"), 10_000);
		edited.setText("unsaved\n");
		expect(edited.dirty, "editing the renamed file did not mark it unsaved");
		expect(!(await explorer.apply({ op: "move", path: "smoke-made2.md", to: "smoke-made3.md" })), "a file with unsaved edits was moved");
		expect([...document.querySelectorAll(".toast")].some((el) => el.textContent?.includes("保存してから")), "refusing to move an unsaved file said nothing");
		expect((await files.tree("")).some((entry) => entry.name === "smoke-made2.md"), "the refused move moved the file");
		edited.setText("");
		closeFront();
		await files.fs({ op: "trash", path: "smoke-made2.md" });
		return `created a folder, moved + renamed a file into it, case-only rename; escapes (read, list, write, move) and overwrites refused; ${links}; a file named in the tree opened, renamed with F2, kept selected, its tab followed; not moved with unsaved edits`;
	});

	await check("long-names", async () => {
		// A name too long for its row ends in "…" inside the row, instead of running past it and being cut.
		const explorer = first.explorer;
		const name = `smoke-${"long-folder-name-".repeat(8)}end`;
		expect(await explorer.apply({ op: "create-dir", path: name }), "could not create the long-named folder");
		try {
			const row = await until("the long-named folder's row", () => [...explorer.el.querySelectorAll<HTMLElement>(".tree-row")].find((el) => el.title === name) ?? null);
			row.scrollIntoView({ block: "nearest" });
			const label = row.querySelector<HTMLElement>(".tree-name")!;
			const style = getComputedStyle(label);
			expect(style.textOverflow === "ellipsis", `the name's text-overflow is ${style.textOverflow}`);
			expect(label.scrollWidth > label.clientWidth, "the long name did not need cutting: the test name is too short");
			const right = label.getBoundingClientRect().right;
			// The panel's edge, not the tree's: the tree's box itself used to widen past the panel with the name.
			const edge = document.getElementById("panel-host")!.getBoundingClientRect().right;
			expect(right <= edge + 0.5, `the name runs ${Math.round(right - edge)}px past the panel's edge instead of ending in "…"`);
			await shot("long-names");
		} finally {
			await files.fs({ op: "trash", path: name });
		}
		return "a name longer than its row ends in an ellipsis inside the row";
	});

	await check("file-drop", async () => {
		// Files and folders dragged in from outside (Finder) are copied into the folder dropped on.
		const explorer = first.explorer;
		const same = (got: unknown, want: unknown, what: string) => expect(JSON.stringify(got) === JSON.stringify(want), `${what}: ${JSON.stringify(got)}`);
		// A folder of its own, removed whatever happens (nothing left behind for the next run).
		await files.fs({ op: "create-dir", path: "smoke-drop-dir" });
		await files.fs({ op: "create-file", path: "smoke-drop-dir/smoke-here.md" });
		try {
			same([numbered("notes.md", 2, false), numbered(".env", 2, false), numbered("v1.2", 3, true), numbered("README", 2, false)], ["notes 2.md", ".env 2", "v1.2 3", "README 2"], "names for a copy");
			// Bytes go through untouched (not as text).
			const bytes = new Uint8Array([0, 255, 1, 128, 10, 13, 0xe3, 0x81]);
			const file = (name: string, body: BlobPart): Dropped => ({ name, file: async () => new File([body], name) });
			const folder: Dropped = { name: "smoke-drop-folder", children: async () => [file("a.txt", "エー"), { name: "b", children: async () => [file("c.bin", bytes)] }] };
			const dropped = [file("smoke-drop.txt", "ドロップ"), folder];
			const once = await importDropped(files, "smoke-drop-dir", dropped);
			same(once, { files: 3, renamed: [], top: ["smoke-drop-dir/smoke-drop.txt", "smoke-drop-dir/smoke-drop-folder"] }, "copying files and a folder in");
			const text = async (path: string) => new TextDecoder().decode(await files.fileBytes(path));
			expect((await text("smoke-drop-dir/smoke-drop.txt")) === "ドロップ" && (await text("smoke-drop-dir/smoke-drop-folder/a.txt")) === "エー", "copied text differs");
			same([...(await files.fileBytes("smoke-drop-dir/smoke-drop-folder/b/c.bin"))], [...bytes], "copied bytes");
			// Again: nothing is overwritten, the copies get a number, as Finder does.
			const twice = await importDropped(files, "smoke-drop-dir", dropped);
			same(twice.renamed, [{ from: "smoke-drop.txt", to: "smoke-drop 2.txt" }, { from: "smoke-drop-folder", to: "smoke-drop-folder 2" }], "names taken");
			expect((await text("smoke-drop-dir/smoke-drop.txt")) === "ドロップ", "a dropped file overwrote one there");
			const refused = await files.writeNew("smoke-drop-dir/smoke-drop.txt", new Blob(["x"])).then(() => null, (error: Error) => error.message);
			expect(refused?.includes("同じ名前のファイルがあります"), `writing a new file over one was answered ${JSON.stringify(refused)}`);
			// Larger than what Bun takes in one request unless told otherwise (128 MB): a video, a disk image.
			const large = 130 * 1024 * 1024;
			await files.writeNew("smoke-drop-dir/smoke-large.bin", new Blob([new Uint8Array(large)]));
			same((await files.stat("smoke-drop-dir/smoke-large.bin")).size, large, "the size of a large file copied in");
			expect(await files.writeNew("../smoke-escape.txt", new Blob(["x"])).then(() => false, () => true), "a dropped file was written outside the workspace");

			// Through the tree, as a drop from Finder arrives: onto a file row (its folder), and on empty space (the root).
			await explorer.reveal("smoke-drop-dir/smoke-here.md");
			const row = await until("the file's row", () => [...explorer.el.querySelectorAll<HTMLElement>(".tree-row")].find((el) => el.title.startsWith("smoke-drop-dir/smoke-here.md")) ?? null);
			const folderRow = [...explorer.el.querySelectorAll<HTMLElement>(".tree-row")].find((el) => el.title === "smoke-drop-dir")!;
			const drag = (type: string, target: HTMLElement, name: string) => {
				const transfer = new DataTransfer();
				transfer.items.add(new File([`${name} の中身`], name, { type: "text/plain" }));
				const event = new DragEvent(type, { dataTransfer: transfer, bubbles: true, cancelable: true });
				target.dispatchEvent(event);
				return event;
			};
			const over = drag("dragover", row, "smoke-dropped.md");
			expect(over.defaultPrevented && folderRow.classList.contains("drop-target") && !row.classList.contains("drop-target"), "dragging a file from outside over a file row did not light up its folder");
			await shot("file-drop-target");
			drag("drop", row, "smoke-dropped.md");
			await until("the file dropped on a row is copied into its folder", async () => (await files.tree("smoke-drop-dir")).some((entry) => entry.name === "smoke-dropped.md"));
			expect((await text("smoke-drop-dir/smoke-dropped.md")) === "smoke-dropped.md の中身", "the dropped file's content differs");
			expect(!explorer.el.querySelector(".drop-target"), "the drop target stayed lit after the drop");
			await until("the copied file is selected", () => explorer.el.querySelector<HTMLElement>(".tree-row.selected")?.title.startsWith("smoke-drop-dir/smoke-dropped.md") ?? false);
			await until("the copy was told", () => document.querySelector(".toasts")?.textContent?.includes("smoke-drop-dir に 1 項目をコピーしました") ?? false);
			const overRoot = drag("dragover", explorer.el, "smoke-root-drop.md");
			expect(overRoot.defaultPrevented && explorer.el.classList.contains("drop-target"), "dragging over empty space did not light up the tree");
			drag("drop", explorer.el, "smoke-root-drop.md");
			await until("the file dropped on empty space is copied into the root", async () => (await files.tree("")).some((entry) => entry.name === "smoke-root-drop.md"));
		} finally {
			for (const path of ["smoke-drop-dir", "smoke-root-drop.md"]) await files.fs({ op: "trash", path }).catch(() => {});
		}
		return "files and folders copied in byte for byte, taken names numbered, never overwritten or outside; a drop on a file row goes to its folder, on empty space to the root";
	});

	await check("pdf-half-written", async () => {
		// A PDF read while something is still writing it cannot be shown; once it is whole again the
		// view is back at the page being read (it used to land on the last one).
		const whole = await files.fileBytes("sample.pdf");
		await files.writeNew("smoke-half.pdf", new Blob([whole.slice()]));
		try {
			const view = (await open("smoke-half.pdf")) as PdfTab;
			await withTimeout(view.firstPage, 40_000, "pdf first page render");
			const scroller = view.el.querySelector<HTMLElement>(".pdf-page")!.parentElement!;
			// Zoomed in, so that the first page is all there is to see also in a large window.
			for (let step = 0; step < 12 && view.el.querySelector<HTMLElement>(".pdf-page")!.offsetHeight < scroller.clientHeight * 1.5; step++) view.zoom?.(1);
			scroller.scrollTop = 60;
			expect(view.currentPage() === 1, `the view starts at page ${view.currentPage()}`);
			for (const bytes of [whole.slice(0, 200), whole.slice(0, 300)]) {
				await files.fs({ op: "trash", path: "smoke-half.pdf" });
				await files.writeNew("smoke-half.pdf", new Blob([bytes.slice()]));
				await view.reload?.();
				// Waited for: the watcher may be reading the file as well, and only the newest read shows its result.
				await until("the error of a PDF cut short", () => view.el.querySelector(".viewer-error"), 10_000);
			}
			await files.fs({ op: "trash", path: "smoke-half.pdf" });
			await files.writeNew("smoke-half.pdf", new Blob([whole.slice()]));
			await view.reload?.();
			await until("the pages back", () => view.el.querySelector(".pdf-page"), 10_000);
			const back = () => view.currentPage() === 1 && Math.abs(scroller.scrollTop - 60) <= 2;
			await until("the view back", back, 3000).catch(() => {});
			expect(back(), `after the PDF was whole again the view is at page ${view.currentPage()}, ${scroller.scrollTop}px down (it was at page 1, 60px down)`);
			closeFront();
			return "the view is back where it was after a PDF was read half-written";
		} finally {
			await files.fs({ op: "trash", path: "smoke-half.pdf" }).catch(() => {});
		}
	});

	await check("access-control", async () => {
		const withToken = new URL(files.fileUrl("hello.py"), location.href);
		const noToken = new URL(withToken);
		noToken.searchParams.delete("t");
		const wrongToken = new URL(withToken);
		wrongToken.searchParams.set("t", "wrong");
		for (const url of [noToken, wrongToken, new URL("/api/config", location.href)]) {
			const { status } = await fetch(url);
			expect(status === 401, `${url.pathname}${url.search.replace(/t=[^&]*/, "t=…")} answered ${status} without the right token`);
		}
		// Workspace files are served so that they can never run as a page of the app.
		const file = await fetch(withToken);
		const fileCsp = file.headers.get("content-security-policy") ?? "";
		expect(file.ok && fileCsp.includes("sandbox"), `file CSP is "${fileCsp}"`);
		expect(file.headers.get("x-content-type-options") === "nosniff", "file is served without nosniff");
		const pageCsp = (await fetch("/")).headers.get("content-security-policy") ?? "";
		expect(pageCsp.includes("script-src 'self'"), `page CSP is "${pageCsp}"`);
		// The terminal socket without the token must not open.
		const socket = new WebSocket(`ws://${location.host}/ws/pty?root=${encodeURIComponent(files.id)}`);
		const outcome = await new Promise<string>((resolve) => {
			socket.onopen = () => resolve("open");
			socket.onerror = () => resolve("refused");
			socket.onclose = () => resolve("refused");
			setTimeout(() => resolve("no answer"), 5000);
		});
		socket.close();
		expect(outcome === "refused", `terminal socket without the token: ${outcome}`);
		return "no token or a wrong one: 401 for files, config and the terminal socket; files are sandboxed + nosniff; page CSP allows only its own scripts";
	});

	await check("keyboard", async () => {
		const mac = formatChord("cmd+shift+d", true);
		const other = formatChord("cmd+shift+d", false);
		expect(mac === "⇧⌘D" && other === "Ctrl+Shift+Alt+D", `shortcut labels are "${mac}" / "${other}"`);
		const before = textScale();
		workspaces.switchTo(first);
		zoomText(1);
		const scaled = getComputedStyle(document.documentElement).getPropertyValue("--zoom").trim();
		expect(textScale() > before && Number(scaled) === textScale(), `text scale is ${textScale()} (css ${scaled})`);
		zoomText(0);
		expect(textScale() === 1, "text scale did not reset");
		return `shortcut labels ${mac} / ${other}; text zoom ${before} -> ${scaled} -> 1`;
	});

	await check("settings", async () => {
		const cssVar = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
		// The app's own colours are neutral greys; only the accent has a hue.
		for (const name of ["background", "surface", "surfaceRaised", "border", "text", "textMuted"] as const) {
			const color = boot.defaults.theme[name];
			const [r, g, b] = [1, 3, 5].map((at) => color.slice(at, at + 2).toLowerCase());
			expect(r === g && g === b, `default theme.${name} (${color}) is not a neutral grey`);
		}
		// A hand-edited ~/.verterm/config.json passes the same filter as a save:
		// a section replaced by null or a chord list written as one string is dropped.
		const read = configOverrides(boot.defaults, { terminal: null, keys: { newTab: "cmd+t", closeTab: ["cmd+e"] }, unknown: 1 });
		expect(JSON.stringify(read) === '{"keys":{"closeTab":["cmd+e"]}}', `config file filter kept ${JSON.stringify(read)}`);
		// A value of another type than the setting takes is dropped too (a number as text, a word that is not a choice).
		const typed = configOverrides(boot.defaults, { terminal: { fontSize: "huge", shell: 5, shellArgs: "-l", scrollback: 5000 }, editor: { autoSaveDelay: "soon" }, tex: { command: 7 }, session: { resumeAgents: "always" } });
		expect(JSON.stringify(typed) === '{"terminal":{"scrollback":5000}}', `config file filter kept values of the wrong type: ${JSON.stringify(typed)}`);
		// config.json edited by hand while the app runs: a change in the app (which saves every setting it holds)
		// writes over the settings it changed, and leaves the rest as written.
		const byHand = JSON.stringify({ terminal: { fontSize: 14, shell: "/bin/zsh" }, keys: { newTab: ["cmd+e"] } });
		const over = await api.smokeConfigFile(byHand, { terminal: { fontSize: 13.5 }, theme: { accent: "#112233" } }, { terminal: { fontSize: 13.5 }, theme: { accent: "#445566" } });
		expect(sameJson(over, { saved: { theme: { accent: "#445566" }, terminal: { shell: "/bin/zsh", fontSize: 14 }, keys: { newTab: ["cmd+e"] } }, files: 1 }), `a change in the app over a hand-edited config.json saved ${JSON.stringify(over)}`);
		// Changed in both: the app's, which is the later one. Half written: the app's settings, with a copy of what was there.
		const both = await api.smokeConfigFile(byHand, {}, { terminal: { fontSize: 20 } });
		expect((both.saved as { terminal?: { fontSize?: number } }).terminal?.fontSize === 20, `a setting changed in both saved ${JSON.stringify(both)}`);
		const broken = await api.smokeConfigFile('{ "terminal": ', { terminal: { fontSize: 14 } }, { terminal: { fontSize: 14 } });
		expect(sameJson(broken, { saved: { terminal: { fontSize: 14 } }, files: 2 }), `over a half-written config.json saved ${JSON.stringify(broken)}`);
		// Every choice the settings window offers passes the filter (its list of words is written apart from the pages').
		const { PAGES } = await import("./settings/pages");
		for (const field of PAGES.flatMap((page) => page.fields)) {
			if (field.kind !== "choice" || !field.at) continue;
			for (const option of field.options ?? []) {
				const at: string[] = [...field.at];
				const edited = at.reduceRight<unknown>((value, key) => ({ [key]: value }), option.value);
				const kept = JSON.stringify(configOverrides(boot.defaults, edited) ?? null);
				const isDefault = at.reduce<unknown>((value, key) => (value as Record<string, unknown>)?.[key], boot.defaults) === option.value;
				expect(isDefault ? kept === "null" : kept === JSON.stringify(edited), `the config filter drops the choice ${at.join(".")} = ${String(option.value)} (kept ${kept})`);
			}
		}
		expect(boot.configError === null, `smoke run reports a config problem: ${boot.configError}`);
		// Smoke runs show sample data: they never report (or touch) the user's Claude Code settings.
		const hooks = await api.agentHooks();
		expect(hooks.claude === false && hooks.codex === false && hooks.opencode === false, `agent hooks report the user's own Claude Code / Codex / OpenCode settings in a smoke run: ${JSON.stringify(hooks)}`);
		document.getElementById("btn-settings")!.click();
		const panel = await until("settings window", () => document.querySelector<HTMLElement>(".settings"));
		const field = (label: string) => panel.querySelector<HTMLInputElement>(`input[type="text"][aria-label="${label}"], input[type="number"][aria-label="${label}"]`)!;
		const type = (label: string, value: string) => {
			field(label).value = value;
			field(label).dispatchEvent(new Event("change", { bubbles: true }));
		};
		const browserTab = panel.querySelector<HTMLElement>('.settings-tab[data-page="browser"]');
		expect(browserTab, "settings have no ブラウザー page");
		browserTab.click();
		expect(
			panel.querySelector<HTMLInputElement>('input[aria-label="ショートカット（3つまで）"]')?.value === boot.config.browser.shortcuts.join(", "),
			"the ブラウザー page does not show the shortcuts",
		);
		await shot("settings-browser");
		// What is typed there reaches the live configuration the start page reads
		// (the "browser" check shows the cards follow it).
		const shortcutsBefore = boot.config.browser.shortcuts.join(", ");
		type("ショートカット（3つまで）", "example.com/docs, localhost:5173");
		expect(
			JSON.stringify(boot.config.browser.shortcuts) === '["example.com/docs","localhost:5173"]',
			`shortcuts typed in the settings did not reach the configuration: ${JSON.stringify(boot.config.browser.shortcuts)}`,
		);
		// The start page shows three cards: a fourth is cut off here, and the user is told.
		// Added to three already there, so the kept value equals the old one and the box must still be redrawn.
		type("ショートカット（3つまで）", "a.example, b.example, c.example");
		type("ショートカット（3つまで）", "a.example, b.example, c.example, d.example");
		expect(
			JSON.stringify(boot.config.browser.shortcuts) === '["a.example","b.example","c.example"]' && field("ショートカット（3つまで）").value === "a.example, b.example, c.example",
			`four shortcuts were kept as ${JSON.stringify(boot.config.browser.shortcuts)}`,
		);
		expect([...document.querySelectorAll(".toast")].some((el) => el.textContent?.includes("3 つまで")), "cutting the shortcuts to three gave no toast");
		type("ショートカット（3つまで）", shortcutsBefore);
		panel.querySelector<HTMLElement>(".settings-tab")?.click();
		// Switching the theme changes the app and the terminal's 16 colours together.
		const cards = () => [...panel.querySelectorAll<HTMLElement>(".theme-card")];
		const chosen = () => panel.querySelector<HTMLElement>(".theme-card.active")?.dataset.theme ?? "none";
		const choose = (id: string) => cards().find((card) => card.dataset.theme === id)!.click();
		expect(cards().length >= 8 && chosen() === "verterm", `theme list has ${cards().length} entries, "${chosen()}" selected`);
		expect(cards().every((card) => card.querySelector<HTMLElement>(".theme-preview")!.offsetHeight > 30), "theme cards have no preview");
		const selectionBefore = terminal.selectionColors();
		choose("dracula");
		expect(cssVar("--bg") === "#282a36" && boot.config.theme.ansi[1] === "#ff5555", `Dracula gave background ${cssVar("--bg")}, red ${boot.config.theme.ansi[1]}`);
		// The terminal's selection is drawn in the new theme's text colour, not the old one's.
		const selection = terminal.selectionColors();
		const draculaText = boot.config.theme.text.toLowerCase();
		expect(
			selectionBefore && selection && selection.foreground.toLowerCase() === draculaText && selection.background.toLowerCase().startsWith(draculaText) && selection.foreground !== selectionBefore.foreground,
			`terminal selection after the theme switch: ${JSON.stringify(selection)} (was ${JSON.stringify(selectionBefore)}, text ${draculaText})`,
		);
		await until("the server takes the theme over", async () => (await api.config()).config.theme.preset === "dracula");
		choose("verterm");
		expect(cssVar("--bg") === "#161616" && (boot.config.theme.preset as string) === "verterm", "the default theme did not come back");
		const before = boot.config.theme.accent;
		type("アクセント", "#ff8800");
		expect(cssVar("--accent") === "#ff8800", `accent on screen is ${cssVar("--accent")}`);
		await until("the server takes the colour over", async () => (await api.config()).config.theme.accent === "#ff8800");
		expect((boot.config.theme.preset as string) === "custom" && chosen() === "none", "an edited colour still claims to be the preset");
		choose("verterm");
		expect(cssVar("--accent").toLowerCase() === before.toLowerCase() && boot.config.theme.preset === "verterm", "accent did not go back");

		// A terminal follows the font size without being reopened.
		panel.querySelector<HTMLElement>('[data-page="terminal"]')!.click();
		const size = boot.config.terminal.fontSize;
		first.layout.focusTerminal();
		const shown = first.layout.visibleViews().find((view): view is TerminalTab => view.kind === "terminal");
		expect(shown, "no terminal is visible");
		const rows = () => shown.screenText().split("\n").length;
		const fitted = await until("terminal is laid out", () => (rows() > 1 ? rows() : 0));
		type("文字の大きさ", String(size + 6));
		await until("terminal uses the new size", () => rows() < fitted);
		type("文字の大きさ", String(size));

		// Rebinding a shortcut: record a key, and the new chord runs the action.
		panel.querySelector<HTMLElement>('[data-page="keys"]')!.click();
		const key = () => [...panel.querySelectorAll<HTMLElement>(".settings-row")].find((row) => row.textContent?.includes("グループ一覧"))!.querySelector<HTMLElement>(".settings-key")!;
		const press = (init: KeyboardEventInit) => window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
		const original = [...boot.config.keys.toggleSidebar];
		key().click();
		press({ code: "KeyJ", key: "j", ctrlKey: true, altKey: true });
		expect(boot.config.keys.toggleSidebar[0] === "ctrl+alt+j", `recorded "${boot.config.keys.toggleSidebar[0]}"`);
		const hidden = () => document.body.classList.contains("sidebar-hidden");
		const was = hidden();
		press({ code: "KeyJ", key: "j", ctrlKey: true, altKey: true });
		expect(hidden() !== was, "the new shortcut does not run its action");
		press({ code: "KeyJ", key: "j", ctrlKey: true, altKey: true });
		boot.config.keys.toggleSidebar = original;
		await api.saveConfig(boot.config);
		// Every row's control ends at the same x, whatever kind it is, also on a
		// row with nothing to reset (the hooks buttons).
		for (const page of ["general", "agents"]) {
			panel.querySelector<HTMLElement>(`[data-page="${page}"]`)!.click();
			const edges = [...panel.querySelectorAll<HTMLElement>(".settings-control")].map((control) => Math.round(control.lastElementChild!.getBoundingClientRect().right));
			expect(edges.length >= 4 && new Set(edges).size === 1, `controls on the ${page} page end at different positions: ${edges.join(", ")}`);
		}
		// A field that holds a lot (a long text) gets the row's full width under its label;
		// a switch stays at the right of its label.
		const rowOf = (label: string) => [...panel.querySelectorAll<HTMLElement>(".settings-row")].find((each) => each.querySelector(".settings-label > span")?.textContent === label)!;
		panel.querySelector<HTMLElement>('[data-page="general"]')!.click();
		const folderRow = rowOf("起動時に開くフォルダー");
		const folderBox = folderRow.querySelector<HTMLInputElement>("input")!;
		const folderLabel = folderRow.querySelector<HTMLElement>(".settings-label")!;
		const labelGap = folderBox.getBoundingClientRect().top - folderLabel.getBoundingClientRect().bottom;
		expect(labelGap >= 0 && labelGap <= 12, `the folder box is ${Math.round(labelGap)}px below its label`);
		expect(
			folderRow.classList.contains("stack") && folderBox.offsetWidth > folderRow.offsetWidth * 0.8,
			`the folder box is not under its label at full width (${folderBox.offsetWidth}px of ${folderRow.offsetWidth}px)`,
		);
		panel.querySelector<HTMLElement>('[data-page="agents"]')!.click();
		const switchRow = rowOf("デスクトップ通知");
		expect(switchRow.classList.contains("inline") && Math.abs(switchRow.querySelector<HTMLElement>(".settings-switch")!.getBoundingClientRect().top - switchRow.querySelector<HTMLElement>(".settings-label")!.getBoundingClientRect().top) < 12, "a switch is not beside its label");
		// A choice: a row of buttons; clicking one sets the value, the arrow keys move along the row.
		const choice = (value: string) => panel.querySelector<HTMLButtonElement>(`.settings-choice [data-value="${value}"]`)!;
		const compactBefore = boot.config.usage.compact;
		expect(choice("bar") && choice("pie"), "the agents page has no choice for the folded usage panel");
		choice("pie").click();
		expect(boot.config.usage.compact === "pie" && choice("pie").getAttribute("aria-checked") === "true", `choosing 円グラフ set ${boot.config.usage.compact}`);
		choice("pie").focus();
		choice("pie").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
		expect((boot.config.usage.compact as string) === "bar" && document.activeElement === choice("bar"), `ArrowLeft in the choice set ${boot.config.usage.compact}`);
		boot.config.usage.compact = compactBefore;
		// Every page, for comparing the controls by eye.
		for (const tab of [...panel.querySelectorAll<HTMLElement>(".settings-tab")]) {
			tab.click();
			await shot(`settings-page-${tab.dataset.page}`);
		}
		press({ key: "Escape", code: "Escape" });
		await until("settings close", () => !document.querySelector(".settings"));
		return "greys are neutral; theme switch and accent applied live and saved; terminal font follows; shortcut rebound";
	});

	await check("usage-growing-log", async () => {
		// Claude Code's session log grows while it runs and is read every minute:
		// only the added lines are read, a half-written line waits until it is whole.
		const { first, grown, unchanged, rewritten } = await api.smokeGrowingLog();
		const same = (a: number[], b: number[]) => a.length === b.length && a.every((value, index) => value === b[index]);
		expect(same(first.found, [1, 2]), `first read found ${JSON.stringify(first.found)} (expected [1,2]; the half-written line waits)`);
		expect(same(grown.found, [1, 2, 3, 4]), `after the log grew, found ${JSON.stringify(grown.found)} (expected [1,2,3,4])`);
		const added = grown.bytesRead - first.bytesRead;
		expect(added < grown.size - 20, `the grown log was read again from the start (${added} of ${grown.size} bytes)`);
		expect(unchanged.opens === grown.opens && same(unchanged.found, grown.found), `an unchanged log was opened again (${grown.opens} → ${unchanged.opens} reads)`);
		expect(same(rewritten.found, [9]), `a log rewritten shorter gave ${JSON.stringify(rewritten.found)} (expected [9])`);
		return `half-written line kept for later; ${added} bytes read after the log grew to ${grown.size}; unchanged log not read; a shorter rewrite read from the start`;
	});

	await check("usage", async () => {
		const panel = await until("usage panel", () => {
			const el = document.getElementById("usage")!;
			return !el.hidden && el.querySelectorAll(".usage-provider").length === 4 ? el : null;
		});
		const names = [...panel.querySelectorAll(".usage-name > .usage-link")].map((el) => el.textContent);
		const bars = panel.querySelectorAll<HTMLElement>(".usage-fill");
		expect(bars.length >= 4 && [...bars].every((bar) => bar.offsetWidth > 0), "usage bars are not drawn");
		expect(panel.querySelector('[data-provider="openai"] .usage-reset')?.textContent?.startsWith("あと"), "the reset time is not shown");
		expect(panel.querySelector('[data-provider="antigravity"] .usage-fill'), "Antigravity usage is not shown");
		// Codex's meters keep their source in the hover tooltip rather than cluttering the panel with an extra line.
		expect(!panel.querySelector('[data-provider="openai"] .usage-source'), "usage source line should not be shown inline");
		const source = panel.querySelector<HTMLElement>('[data-provider="openai"]')?.title ?? "";
		expect(/^Codex アプリの \d+\/\d+ \d+:\d\d の記録$/.test(source), `the Codex record's tooltip reads ${JSON.stringify(source)}`);
		await shot("usage-open");
		// Read from a real-shaped log: the desktop app's session (originator), the record's time, its 30-day window.
		const { provider: fromLog, at } = await api.smokeCodexUsage();
		const recorded = new Date(at);
		const want = `Codex アプリの ${recorded.getMonth() + 1}/${recorded.getDate()} ${recorded.getHours()}:${String(recorded.getMinutes()).padStart(2, "0")} の記録`;
		expect(
			fromLog.source === want && fromLog.plan === "free" && fromLog.meters.length === 1 && fromLog.meters[0]!.label === "30日" && fromLog.meters[0]!.usedPercent === 1,
			`Codex's usage read from a log: ${JSON.stringify(fromLog)} (source wanted ${JSON.stringify(want)})`,
		);
		// Parse a real-shaped `agy usage --json` response (5h first, weekly second, secondary group note).
		const { provider: fromAgy } = await api.smokeAntigravityUsage();
		expect(
			fromAgy.id === "antigravity" &&
				fromAgy.meters.length === 2 &&
				fromAgy.meters[0]!.label === "5時間" &&
				Math.round(fromAgy.meters[0]!.usedPercent ?? -1) === 14 &&
				fromAgy.meters[1]!.label === "7日" &&
				Math.round(fromAgy.meters[1]!.usedPercent ?? -1) === 4 &&
				fromAgy.source?.includes("他モデル: 5時間 10%"),
			`Antigravity usage parsed: ${JSON.stringify(fromAgy)}`,
		);
		const sidebarEl = document.getElementById("sidebar")!;
		expect(panel.getBoundingClientRect().bottom <= sidebarEl.getBoundingClientRect().bottom + 1, "usage panel is cut off");

		// Folding: the heading folds the panel to one line per service, keeps the
		// refresh button, and the state is saved; the reset times move into the titles.
		const openHeight = panel.offsetHeight;
		const toggle = () => panel.querySelector<HTMLButtonElement>(".usage-toggle")!;
		const { collapsed: collapsedBefore, compact: compactBefore } = boot.config.usage;
		boot.config.usage.compact = "bar";
		if (collapsedBefore) toggle().click();
		toggle().focus();
		toggle().click();
		expect(document.activeElement === toggle(), "folding the usage panel took the keyboard focus off its heading");
		await shot("usage-collapsed-bar");
		// One line per meter, not per service: two windows take two lines.
		const groups = [...panel.querySelectorAll<HTMLElement>(".usage-compact-row")];
		const lines = [...panel.querySelectorAll<HTMLElement>(".usage-compact-bars .usage-compact-meter")];
		const meterCount = groups.reduce((sum, group) => sum + group.querySelectorAll(".usage-compact-meter").length, 0);
		const lineHeight = parseFloat(getComputedStyle(panel).lineHeight) || 17;
		expect(
			boot.config.usage.collapsed && toggle().getAttribute("aria-expanded") === "false" && groups.length === 4 && lines.length === 7 && lines.length === meterCount && lines.every((line) => line.offsetHeight < lineHeight * 1.5),
			`folded (bar) panel: collapsed=${boot.config.usage.collapsed}, ${groups.length} services, ${lines.length} lines, heights ${lines.map((line) => line.offsetHeight).join("/")}`,
		);
		const lineTops = lines.map((line) => Math.round(line.getBoundingClientRect().top));
		expect(new Set(lineTops).size === lines.length, `folded meters share a line: tops ${lineTops.join(", ")}`);
		// Every bar starts and ends at the same x, and the amount's digits do not move it.
		const barEdges = () => [...panel.querySelectorAll<HTMLElement>(".usage-track.mini")].map((bar) => { const box = bar.getBoundingClientRect(); return `${Math.round(box.left)}-${Math.round(box.right)}`; });
		const edgesBefore = barEdges();
		expect(edgesBefore.length === 7 && new Set(edgesBefore).size === 1, `folded bars are not in line: ${edgesBefore.join(", ")}`);
		const digits = panel.querySelector<HTMLElement>(".usage-compact-bars .usage-percent > span")!;
		const shownBefore = digits.textContent;
		for (const text of ["0%", "100%"]) {
			digits.textContent = text;
			expect(barEdges().join() === edgesBefore.join(), `the bars moved when an amount became ${text}: ${barEdges().join(", ")}`);
		}
		digits.textContent = shownBefore;
		expect(panel.querySelector(".usage-head .icon-btn") && panel.querySelectorAll(".usage-compact-meter .usage-fill").length >= 4, "the folded panel lost its refresh button or its bars");
		expect(panel.offsetHeight < openHeight * 0.65, `folding did not save room (${panel.offsetHeight}px of ${openHeight}px)`);
		expect([...panel.querySelectorAll<HTMLElement>(".usage-compact-meter")].some((meter) => meter.title.includes("リセット")), "the folded meters do not tell the reset time on hover");
		expect(!panel.querySelector(".usage-reset"), "the folded panel still shows reset times");
		await until("the folded state is saved", async () => (await api.config()).config.usage.collapsed === true);
		// "pie": one column per service, drawn as SVG.
		boot.config.usage.compact = "pie";
		toggle().click();
		toggle().click();
		await shot("usage-collapsed-pie");
		const columns = panel.querySelectorAll(".usage-compact-column");
		// One cell per meter, all equally wide; only a label too long for its share ("プレミアム" in a
		// narrow sidebar) widens its own cell. The digits never change a width.
		const cells = [...panel.querySelectorAll<HTMLElement>(".usage-compact-pies-row .usage-compact-meter")];
		const cellWidths = () => cells.map((cell) => Math.round(cell.getBoundingClientRect().width));
		const shortCells = cellWidths().filter((_, index) => (cells[index]!.querySelector(".usage-compact-label")?.textContent ?? "").length <= 3);
		expect(
			columns.length === 4 && cells.length === 7 && panel.querySelectorAll("svg.usage-pie").length === 7 && shortCells.length >= 6 && Math.max(...shortCells) - Math.min(...shortCells) <= 1,
			`folded (pie) panel: ${columns.length} services, cells ${cellWidths().join("/")}`,
		);
		const pieDigits = panel.querySelector<HTMLElement>(".usage-compact-pies-row .usage-percent > span")!;
		const widthsBefore = cellWidths().join("/");
		const pieShown = pieDigits.textContent;
		for (const text of ["0%", "100%"]) {
			pieDigits.textContent = text;
			expect(cellWidths().join("/") === widthsBefore, `the pies moved when an amount became ${text}: ${cellWidths().join("/")} (was ${widthsBefore})`);
		}
		pieDigits.textContent = pieShown;
		const row = panel.querySelector<HTMLElement>(".usage-compact-pies-row")!;
		expect(row.scrollWidth <= row.clientWidth + 1 && panel.getBoundingClientRect().bottom <= sidebarEl.getBoundingClientRect().bottom + 1, `the pies do not fit in the sidebar (${sidebarEl.offsetWidth}px): ${row.scrollWidth} in ${row.clientWidth}px, cells ${widthsBefore}, ends at ${Math.round(panel.getBoundingClientRect().bottom)} of ${Math.round(sidebarEl.getBoundingClientRect().bottom)}`);
		// Back as it was.
		boot.config.usage.compact = compactBefore;
		if (boot.config.usage.collapsed !== collapsedBefore) toggle().click();
		await api.saveConfig(boot.config);
		return `${names.join(", ")} (sample data in smoke runs); folds to ${lines.length} lines (bar, bars in line whatever the digits) or ${cells.length} equal pies, state saved`;
	});

	await check("statusbar", async () => {
		const bar = document.getElementById("statusbar")!;
		const button = (name: string) => bar.querySelector<HTMLButtonElement>(`.statusbar-item.${name}`)!;
		expect(!bar.hidden && bar.offsetHeight === 26 && Math.round(bar.getBoundingClientRect().bottom) === window.innerHeight, `the status bar is ${bar.hidden ? "hidden" : `${bar.offsetHeight}px tall`}`);

		// Keep awake: smoke runs flip the state only, and start no program.
		if (!isWindows) {
			await until("the keep-awake button", () => !button("awake").hidden);
			const pressed = () => button("awake").getAttribute("aria-pressed") === "true";
			expect(!pressed(), "keep awake is on at launch");
			button("awake").click();
			await until("keep awake on", async () => pressed() && (await api.keepAwake()).on);
			await shot("statusbar-awake");
			button("awake").click();
			await until("keep awake off", async () => !pressed() && !(await api.keepAwake()).on);
		}

		// Ports: a status of its own for the terminal (a real listener would need another program).
		const menu = () => document.querySelector<HTMLElement>(".menu");
		const statusBefore = terminal.status!;
		const activeBefore = layout.activeView;
		terminal.status = { ...statusBefore, ports: [5173] };
		workspaces.renameGroup(first.group, first.group.name ?? "");
		await until("the port count", () => button("ports").textContent === "1");
		button("ports").click();
		const rows = () => [...(menu()?.querySelectorAll<HTMLButtonElement>(".menu-item") ?? [])];
		expect(rows().some((row) => row.textContent === `:5173 — ${first.root.name}`), `the ports menu reads ${rows().map((row) => row.textContent).join(" / ")}`);
		expect(menu()!.getBoundingClientRect().bottom <= bar.getBoundingClientRect().top, "the ports menu does not open above the bar");
		await shot("statusbar-ports");
		rows()[0]!.click();
		await until("the port opened in the built-in browser", () => first.layout.activeView?.kind === "browser");
		first.layout.closeActive();
		if (activeBefore) workspaces.reveal(first, activeBefore);
		terminal.status = { ...statusBefore, ports: [] };
		workspaces.renameGroup(first.group, first.group.name ?? "");
		await until("no ports", () => button("ports").textContent === "0");
		button("ports").click();
		expect(rows().length === 1 && rows()[0]!.disabled && rows()[0]!.textContent!.includes("ありません"), "the ports menu does not say there are none");
		pressEscape();
		await until("the menu closes", () => !menu());
		terminal.status = statusBefore;

		// CPU and memory, read every 10 s: wait for a reading that has this terminal in it.
		if (!isWindows) {
			await until("the resources are measured", () => {
				if (button("resources").hidden || !/^CPU \d+% · [\d.]+ (MB|GB)$/.test(button("resources").textContent ?? "")) return false;
				button("resources").click();
				const found = rows().some((row) => !row.disabled);
				if (!found) pressEscape();
				return found;
			});
			await shot("statusbar-resources");
			const listed = rows().length;
			rows()[0]!.click();
			await until("a terminal in front", () => !menu() && workspaces.current.layout.activeView?.kind === "terminal");
			workspaces.switchTo(first);
			if (activeBefore) workspaces.reveal(first, activeBefore);
			expect(listed >= 1, "no terminal is listed");
		}

		// The setting hides it.
		document.getElementById("btn-settings")!.click();
		const panel = await until("settings window", () => document.querySelector<HTMLElement>(".settings"));
		panel.querySelector<HTMLElement>('.settings-tab[data-page="general"]')!.click();
		const toggle = () => panel.querySelector<HTMLInputElement>('input[aria-label="ステータスバー"]')!;
		const height = () => bar.getBoundingClientRect().height;
		toggle().click();
		expect(bar.hidden && height() === 0 && !boot.config.statusBar.show, "turning the setting off left the status bar");
		toggle().click();
		expect(!bar.hidden && boot.config.statusBar.show, "turning the setting on did not bring the status bar back");
		document.getElementById("btn-settings")!.click();
		await until("settings close", () => !document.querySelector(".settings"));
		return `26px bar; keep awake toggles (stubbed); ports listed, opened and counted; ${isWindows ? "no resources on Windows" : "CPU and memory read and listed"}; the setting hides it`;
	});

	await check("jump-anywhere", async () => {
		const palette = () => document.querySelector<HTMLElement>(".palette");
		const names = () => [...(palette()?.querySelectorAll(".palette-row .palette-name") ?? [])].map((el) => el.textContent ?? "");
		const input = () => palette()!.querySelector<HTMLInputElement>(".palette-input")!;
		const press = (key: string) => input().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
		const home = workspaces.current;
		const group = home.group;
		const front = home.layout.activeView!;
		const nameBefore = group.name;
		workspaces.renameGroup(group, "smoke-jump");
		const other = workspaces.create(home.root);
		await withTimeout(other.terminal.whenReady, TERMINAL_WAIT_MS, "pty ready");

		// The button at the top of the left column.
		const jump = document.getElementById("btn-jump")!;
		expect(jump.textContent!.includes("検索") && jump.getBoundingClientRect().bottom <= document.querySelector(".sidebar-head")!.getBoundingClientRect().top, "no search button above the sidebar's head");
		jump.click();
		await until("the picker", () => names().length > 0);
		const total = workspaces.list.reduce((sum, workspace) => sum + workspaces.views(workspace).length + workspace.groups.filter((each) => each.name).length, 0);
		expect(names().length === Math.min(total, 60), `${names().length} entries for ${total} tabs and named groups`);
		await shot("jump-anywhere");
		const box = () => {
			const { left, top, width, height } = palette()!.getBoundingClientRect();
			return [left, top, width, height].map(Math.round).join(" ");
		};
		const full = box();
		input().value = "nothing is called this";
		input().dispatchEvent(new Event("input", { bubbles: true }));
		await until("no entries", () => names().length === 0);
		expect(box() === full, `the picker moved or changed its size with no entries: ${full} -> ${box()}`);
		press("Escape");
		expect(!palette(), "Esc did not close the picker");

		// The shortcut, a search by the group's name, and Enter: back to the other workspace's tab.
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", code: "KeyJ", metaKey: isMac, ctrlKey: !isMac, shiftKey: !isMac, bubbles: true, cancelable: true }));
		await until("the picker by its shortcut", () => names().length > 0);
		input().value = "smoke-jump";
		input().dispatchEvent(new Event("input", { bubbles: true }));
		expect(names()[0] === "smoke-jump", `searching the group's name gave ${names().join(" / ")}`);
		press("Enter");
		expect(!palette() && workspaces.current === home && home.group === group, "Enter did not go to the group");

		workspaces.close(other.workspace);
		workspaces.renameGroup(group, nameBefore ?? "");
		workspaces.reveal(home, front);
		return `${total} entries; opened by the button and the shortcut; a group found by name is brought to the front`;
	});

	await check("launch-tidy", async () => {
		// The hook script and ~/.verterm are POSIX only (see src/bun/agent-hooks.ts).
		if (isWindows) return "skipped on Windows (no agent hooks there)";
		// verTerm's real hook script in a made-up home, with the folder an earlier version used to
		// choose the model left there and turned on: a prompt goes through at once, and nothing is printed.
		const { home, script } = await api.smokeAgentHook();
		const quote = (arg: string) => `'${arg.replaceAll("'", `'\\''`)}'`;
		const hookInput = JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "smoke-session", cwd: boot.root.path, prompt: "認証まわりを全部見直して、テストも足してください" });
		const hookStarted = performance.now();
		terminal.send(`printf '%s' ${quote(hookInput)} | HOME=${quote(home)} TERM_PROGRAM=verTerm sh ${quote(script)} claude running; echo "hook-out[$?]"\r`);
		await until("the hook finished", () => terminal.output().includes("hook-out[0]"), 35_000);
		const hookMs = Math.round(performance.now() - hookStarted);
		expect(hookMs < 5_000, `the hook took ${hookMs} ms: it waited on something`);
		const printed = terminal.output().split("hook-out[0]")[0]!.split("\n").at(-1) ?? "";
		expect(!printed.includes("decision"), `the hook stopped a prompt: ${JSON.stringify(printed)}`);
		// What launch does with what earlier versions left: the prompt folder, the per-session copies
		// and the task queue judge's folder go, the status line's report the usage panel reads stays.
		const { left } = await api.smokeAgentHook(true);
		expect(
			!left.includes("prompt-judge") && !left.includes("claude-status") && !left.includes("judge") && left.includes("claude-status.json") && left.includes("agent-hook.sh"),
			`launch left ${JSON.stringify(left)}`,
		);
		return `the real hook script lets a prompt through at once with an old prompt folder left on (${hookMs} ms); launch removes what earlier versions left`;
	});

	await check("quick-open", async () => {
		const all = await files.files();
		expect(all.includes("hello.py") && all.includes("docs/notes.md"), `file list is incomplete (${all.length} files)`);
		const fuzzy = rankFiles(all, "hlo");
		const byName = rankFiles(all, "notes");
		expect(fuzzy[0] === "hello.py", `"hlo" ranked ${fuzzy[0]} first`);
		expect(byName[0] === "docs/notes.md", `"notes" ranked ${byName[0]} first`);
		// As Finder writes the name on disk ("カ" and the mark, two characters), and as an IME types it (one).
		const decomposed = "docs/ガイド.md".normalize("NFD");
		expect(rankFiles([decomposed], "ガイド".normalize("NFC"))[0] === decomposed, "a Japanese name as Finder writes it is not found");
		return `${all.length} files indexed; "hlo" -> ${fuzzy[0]}, "notes" -> ${byName[0]}`;
	});

	await check("search", async () => {
		sidebar.show("search");
		const result = await sidebar.search.run(marker);
		expect(result, "search returned nothing");
		expect(result.matchCount === 1, `expected 1 match for the marker, got ${result.matchCount}`);
		expect(result.files[0]?.path === "smoke-dir/smoke-renamed.md", `match is in ${result.files[0]?.path}`);
		expect(result.files[0]!.matches[0]!.line === 6, `match is on line ${result.files[0]!.matches[0]!.line}, not 6`);
		// Options: plain text takes symbols literally, case and regular expressions are honoured.
		const count = async (query: string, caseSensitive: boolean, regex: boolean) => (await files.search(query, { caseSensitive, regex })).matchCount;
		// No match in a listing that stopped early (outside a repository): the panel does not claim there is none anywhere.
		const { SearchPanel } = await import("./search-panel");
		const partial: typeof files = { ...files, search: async () => ({ files: [], matchCount: 0, truncated: true }) };
		const partialPanel = new SearchPanel({ files: () => partial, open: () => {} });
		await partialPanel.run("smoke-nothing");
		const partialSummary = partialPanel.el.querySelector(".search-summary")?.textContent ?? "";
		expect(partialSummary.includes("一部のファイルだけ"), `no match in a partial listing reads "${partialSummary}"`);
		await files.search("(", { caseSensitive: false, regex: false });
		const badRegex = await files.search("(", { caseSensitive: false, regex: true }).then(() => "", (error: Error) => error.message);
		expect(badRegex.includes("正規表現"), `a broken regular expression answered "${badRegex}"`);
		// A pattern that cannot finish (it backtracks without end on these lines) is given up, with a reason,
		// and meanwhile the main process still answers: it is matched off its main thread.
		await files.writeNew("smoke-slow.txt", new Blob([`${"a".repeat(200)}!\n`.repeat(60)]));
		const slowStarted = performance.now();
		const slow = files.search("(a|aa)+$", { caseSensitive: false, regex: true }).then(() => "finished", (error: Error) => error.message);
		await sleep(500);
		const answered = performance.now();
		await files.stat("hello.py");
		const statTook = Math.round(performance.now() - answered);
		const slowAnswer = await slow;
		await files.fs({ op: "trash", path: "smoke-slow.txt" });
		expect(slowAnswer.includes("時間がかかりすぎ"), `a regular expression that cannot finish answered "${slowAnswer}" after ${Math.round(performance.now() - slowStarted)} ms`);
		expect(statTook < 1000, `the main process took ${statTook} ms to answer while a slow regular expression was being matched`);
		const upper = [await count(marker.toUpperCase(), true, false), await count(marker.toUpperCase(), false, false)];
		expect(upper[0] === 0 && upper[1] === 1, `upper-case marker: ${upper[0]} with case, ${upper[1]} without`);
		const pattern = [await count(`${marker}\\s+was`, false, true), await count(`${marker}\\s+was`, false, false)];
		expect(pattern[0] === 1 && pattern[1] === 0, `"${marker}\\s+was": ${pattern[0]} as a regex, ${pattern[1]} as text`);
		const row = sidebar.search.el.querySelector<HTMLElement>(".search-match");
		expect(row, "result row was not rendered");
		row.click();
		await until("result opens in the editor", () => {
			const front = layout.activeView;
			return front?.path === "smoke-dir/smoke-renamed.md" ? front : null;
		});
		// The editor selects the match once its content is in: wait for that, not a fixed time.
		const selected = await until("the match is selected", () => (getSelection()?.toString() === marker ? marker : null), 5_000).catch(
			() => getSelection()?.toString() ?? "",
		);
		expect(selected === marker, `the match is not selected (selection="${selected}")`);
		closeFront();
		sidebar.show("files");
		return `1 match in ${result.files[0]!.path}:${result.files[0]!.matches[0]!.line}, opened at the match (selection="${selected}")`;
	});

	await check("git", async () => {
		await workspaces.refreshGit(first);
		const status = first.git;
		expect(status?.repo, "samples/ is not inside a git repository");
		const entry = status.files.find((file) => file.path === "smoke-dir/smoke-renamed.md");
		expect(entry, `new file is not in git status (${status.files.length} changes)`);
		const opened = workspaces.openDiff(first, entry.path);
		await withTimeout(opened.loaded, 20_000, "diff");
		const added = opened.view.el.querySelectorAll(".diff-row.add").length;
		expect(added >= 3, `diff shows ${added} added lines`);
		closeFront();
		// A diff is only of a file in the workspace.
		const outside = await files.gitDiff(isWindows ? "C:\\Windows\\win.ini" : "/etc/hosts");
		expect(outside === "", `diff of a file outside the workspace returned ${outside.length} chars`);
		// A diff too large to be worth reading whole (an untracked data file: its diff is the file) is cut
		// at 8 MB and says so in its last line, which the view shows as a note.
		await files.writeNew("smoke-huge.txt", new Blob([`${"0123456789".repeat(10)}\n`.repeat(100_000)])); // about 10 MB
		try {
			const huge = await files.gitDiff("smoke-huge.txt");
			expect(huge.length > 7_000_000 && huge.length < 9_000_000, `the diff of a 10 MB file came as ${huge.length} chars`);
			expect(/\n\\ 差分が大きいため、ここで打ち切りました.*\n$/.test(huge), `a diff cut short does not end with the note: ${JSON.stringify(huge.slice(-80))}`);
			expect((await files.gitDiff("smoke-huge.txt")) === huge, "a diff cut short is not cut at the same place each time");
		} finally {
			await files.fs({ op: "trash", path: "smoke-huge.txt" }).catch(() => {});
		}
		sidebar.show("git");
		const rows = await until("changes panel", () => document.querySelectorAll("#panel-host .git-row").length, 5000);
		// Commit graph: commits load with compact per-row SVG rails, 50/50 resizable vertical split, expand to show changed files, and open commit diffs.
		const commitRows = await until("commit graph", () => {
			const list = [...document.querySelectorAll<HTMLButtonElement>("#panel-host .git-commit")];
			return list.length > 0 ? list : null;
		}, 10_000);
		const firstRail = commitRows[0]!.querySelector("svg.git-graph-rail");
		expect(firstRail, "commit row has no graph rail");
		expect(firstRail.getBoundingClientRect().width <= 24, `top linear commit rail too wide (${firstRail.getBoundingClientRect().width}px)`);
		const splitBar = document.querySelector<HTMLElement>("#panel-host .git-split-resizer");
		const changesBox = document.querySelector<HTMLElement>("#panel-host .git-changes-section");
		const graphBox = document.querySelector<HTMLElement>("#panel-host .git-graph-section");
		expect(splitBar && !splitBar.hidden && changesBox && graphBox, "git split resizer is missing");
		const beforeH = changesBox.getBoundingClientRect().height;
		splitBar.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
		const grownH = changesBox.getBoundingClientRect().height;
		expect(grownH > beforeH + 10, `resizer ArrowDown did not grow changes section (${beforeH} -> ${grownH})`);
		splitBar.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
		// Refs parsed from --decorate=full keep slash-named local branches out of "remote" and drop unknown namespaces.
		const sampleRefs = parseGitRefs(
			"HEAD -> refs/heads/feat/perf-agy, refs/heads/fix/slash-branch, refs/remotes/origin/feat/perf-agy, refs/remotes/origin/HEAD, tag: refs/tags/v1.0.0, refs/stash, refs/pull/1/head",
		);
		expect(
			JSON.stringify(sampleRefs) ===
				JSON.stringify([
					{ name: "feat/perf-agy", kind: "head" },
					{ name: "fix/slash-branch", kind: "branch" },
					{ name: "origin/feat/perf-agy", kind: "remote" },
					{ name: "v1.0.0", kind: "tag" },
				]),
			`parseGitRefs misclassified refs: ${JSON.stringify(sampleRefs)}`,
		);
		const history = await files.gitLog(200, 0);
		const allRefs = history.commits.flatMap((commit) => commit.refs);
		expect(allRefs.every((ref) => !ref.name.startsWith("refs/")), `unstripped ref names: ${JSON.stringify(allRefs)}`);
		// Expand the top commit (including merge commits on CI via --first-parent) and capture the graph UI.
		const topHash = commitRows[0]!.dataset.commit!;
		commitRows[0]!.click();
		const expandedFiles = await until("commit expanded", () => {
			const filesEl = document.querySelectorAll<HTMLButtonElement>("#panel-host .git-commit-file");
			const noteEl = document.querySelector("#panel-host .git-commit-note");
			return filesEl.length > 0 ? [...filesEl] : noteEl && noteEl.textContent !== "読み込み中…" ? [] : null;
		}, 10_000);
		await shot("git-graph");
		const outsideCommitDiff = await files.gitCommitDiff(topHash, isWindows ? "C:\\Windows\\win.ini" : "/etc/hosts");
		expect(outsideCommitDiff === "", `commit diff outside workspace returned ${outsideCommitDiff.length} chars`);
		const magicPathspecDiff = await files.gitCommitDiff(topHash, ":(top)README.md");
		expect(magicPathspecDiff === "", `magic pathspec :(top)README.md returned ${magicPathspecDiff.length} chars`);
		// Always verify opening a commit diff tab: prefer a text file so unified diff rows appear.
		const textFile = expandedFiles.find((btn) => /\.(md|py|txt|ts|js|json|svg)$/i.test(btn.dataset.path ?? ""));
		if (textFile) {
			textFile.click();
			await until("commit diff tab opens", () => layout.activeView?.kind === "diff" && layout.activeView.el.querySelectorAll(".diff-row").length > 0, 10_000);
			closeFront();
		} else {
			let verifiedCommitDiff = false;
			let skipped = 0;
			// Page by page: samples/ changes seldom, and its last commit may be further back than one page.
			for (let page = history; !verifiedCommitDiff; ) {
				for (const commit of page.commits) {
					const touched = await files.gitCommitFiles(commit.hash);
					const pick = touched.find((file) => /\.(md|py|txt|ts|js|json|svg)$/i.test(file.path));
					if (!pick) continue;
					const openedCommit = workspaces.openCommitDiff(first, commit.hash, commit.shortHash, pick.path);
					await withTimeout(openedCommit.loaded, 20_000, "commit diff");
					expect(openedCommit.view.el.querySelectorAll(".diff-row").length > 0, `commit diff for ${commit.shortHash}:${pick.path} had no rows`);
					closeFront();
					verifiedCommitDiff = true;
					break;
				}
				if (!page.hasMore) break;
				skipped += page.commits.length;
				page = await files.gitLog(200, skipped);
			}
			expect(verifiedCommitDiff, "could not find any commit touching a text file in samples/ to verify commit diff");
		}
		// Collapse back so the graph stays tidy for later checks.
		document.querySelector<HTMLButtonElement>(`#panel-host .git-commit[data-commit="${topHash}"]`)?.click();
		sidebar.show("files");
		// Every pane's tab strip names the branch and the size of the change.
		await workspaces.refreshGit(first);
		const heads = [...first.layout.el.querySelectorAll<HTMLElement>(".pane-git")];
		if (status.branch) {
			expect(heads.length === first.layout.paneCount && heads.every((head) => head.textContent?.includes(status.branch!)), `pane heads show "${heads.map((head) => head.textContent).join(" | ")}", not the branch`);
			expect(/[+−]\d|\d\*/.test(heads[0]!.textContent ?? ""), `pane head shows no change size: "${heads[0]!.textContent}"`);
		}
		return `branch=${status.branch}, pane head "${heads[0]?.textContent ?? ""}", ${status.files.length} changes, new file is "${entry.status}", diff has ${added} added lines, panel lists ${rows} files and ${commitRows.length} commits`;
	});

	await check("diff-notes", async () => {
		const name = "smoke-notes.txt";
		const rewrite = async (lines: string[]) => {
			await files.fs({ op: "trash", path: name }).catch(() => {});
			await files.writeNew(name, new Blob([`${lines.join("\n")}\n`]));
		};
		await rewrite(["alpha", "bravo", "charlie"]);
		const { view, loaded } = workspaces.openDiff(first, name);
		let agent = false;
		try {
			await withTimeout(loaded, 20_000, "diff");
			const one = <T extends HTMLElement>(selector: string) => view.el.querySelector<T>(selector);
			const rowOfText = (text: string) => [...view.el.querySelectorAll<HTMLElement>(".diff-row.add")].find((row) => row.children[2]!.textContent === `+${text}`)!;
			const add = (text: string) => {
				rowOfText(text).dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
				const button = rowOfText(text).querySelector<HTMLButtonElement>(".diff-add");
				expect(button && view.el.querySelectorAll(".diff-add").length === 1, "the + button does not follow the pointer");
				button.click();
				return one<HTMLTextAreaElement>(".diff-note textarea")!;
			};
			const enter = (target: HTMLElement, init: KeyboardEventInit) => target.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }));
			const input = add("bravo");
			input.value = "ここを直してください";
			enter(input, {});
			expect(input.isConnected, "Enter alone closed the box");
			// The file changes under a half-written note: nothing is redrawn until the box is closed.
			await rewrite(["zero", "alpha", "bravo", "charlie"]);
			await view.reload!();
			expect(input.isConnected && input.value === "ここを直してください" && !rowOfText("zero"), "the diff was redrawn under an open note");
			enter(input, { ctrlKey: true });
			const under = () => rowOfText("bravo").nextElementSibling?.querySelector(".diff-note-text")?.textContent;
			expect(rowOfText("zero") && under() === "ここを直してください", `after adding, the note under "bravo" is ${under()}`);
			const count = () => one(".diff-note-count")!.textContent;
			expect(count() === "1", `the bar says "${count()}"`);
			const second = add("charlie");
			second.value = "消える行";
			enter(second, { metaKey: true });
			await rewrite(["zero", "alpha", "bravo", "delta"]);
			await view.reload!();
			expect(under() === "ここを直してください", "the note did not survive a redraw");
			expect(one(".diff-orphans")?.textContent?.includes("行が変わりました") && one(".diff-orphans")!.textContent!.includes("消える行"), "the note of a changed line is not listed above the diff");
			add("delta").value = "書きかけ";
			await shot("diff-notes");
			one(".diff-note.editing textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
			expect(!one(".diff-note.editing") && count() === "2", "Esc did not cancel the box");
			closeFront();
			expect(layout.views().includes(view), "a tab with unsent notes closed without asking");
			if (isWindows) return "notes survive redraws and an open box; sending is not checked on Windows";
			// A stand-in for an agent: it asks for bracketed paste, reports itself and reads.
			agent = true;
			terminal.send("printf '\\033[?2004h\\033]7777;verterm-agent;claude;done;\\007'; cat >/dev/null\r");
			await until("the agent reports", () => terminal.status?.agentState && terminal.status.process, 20_000);
			layout.revealView(view);
			one<HTMLButtonElement>(".diff-send")!.click();
			await until("the notes reach the terminal", () => terminal.output().includes(`${name}:3`) && terminal.output().includes("消える行"), 10_000);
			expect(layout.activeView === terminal, "the terminal is not in front after sending");
			expect(one(".diff-send")!.hidden && !one(".diff-note"), "the notes stayed after sending");
			return "a note on a line survives redraws and a box being written, is listed when its line changes, warns on close, and is pasted into the agent's terminal";
		} finally {
			if (agent) terminal.send("\x03");
			// Closing twice gets past the warning, if a failure left notes behind.
			for (let tries = 0; tries < 2 && layout.views().includes(view); tries++) {
				layout.revealView(view);
				closeFront();
			}
			await files.fs({ op: "trash", path: name }).catch(() => {});
		}
	});

	await check("git-removed", async () => {
		// A file taken away with `git rm` is listed as deleted, and its diff shows the lines it had
		// (it said there was no difference: the file is in neither the index nor the folder).
		const { files: listed, diff, never } = await api.smokeGitRemoved();
		expect(listed.length === 1 && listed[0]!.path === "gone.txt" && listed[0]!.status === "D" && listed[0]!.staged, `after git rm the changes are ${JSON.stringify(listed)}`);
		const { renderDiff } = await import("./viewers/diff");
		const removed = renderDiff(diff).querySelectorAll(".diff-row.del").length;
		expect(removed === 2, `the diff of a removed file of 2 lines shows ${removed} removed lines: ${JSON.stringify(diff.slice(0, 200))}`);
		expect(never === "", `a file the repository never had has a diff: ${JSON.stringify(never.slice(0, 200))}`);
		return "the diff of a file removed with git rm shows its lines";
	});

	await check("line-middles", async () => {
		// The words, icons, dots and badges of a line share one middle. Words count by the middle of their
		// capitals (measured from the baseline): the line box says nothing about where the letters are.
		workspaces.switchTo(first);
		sidebar.show("files");
		const ruler = h("canvas").getContext("2d")!;
		const wordMiddle = (el: HTMLElement) => {
			const node = [...el.childNodes].find((child) => child.nodeType === Node.TEXT_NODE && child.textContent?.trim());
			if (!node) return null;
			const probe = h("span", { style: "display: inline-block; width: 0; height: 0" });
			el.insertBefore(probe, node);
			const baseline = probe.getBoundingClientRect().bottom;
			probe.remove();
			const { fontWeight, fontSize, fontFamily } = getComputedStyle(el);
			ruler.font = `${fontWeight} ${fontSize} ${fontFamily}`;
			return baseline - ruler.measureText("H").actualBoundingBoxAscent / 2;
		};
		// A web view without text-box (before Safari 18.2 and Chromium 133) centres the line boxes, as before.
		if (!CSS.supports("text-box", "trim-both cap alphabetic")) return "skipped: this web view has no text-box";
		const uneven: string[] = [];
		let measured = 0;
		const inspect = (root: ParentNode, selector: string) => {
			for (const line of [...root.querySelectorAll<HTMLElement>(selector)].slice(0, 8)) {
				if (line.getClientRects().length === 0) continue;
				const middles: [string, number][] = [];
				for (const el of line.querySelectorAll<HTMLElement>("svg, span, button")) {
					if (el.matches(".offscreen, svg *") || el.getClientRects().length === 0 || getComputedStyle(el).visibility === "hidden") continue;
					const box = el.getBoundingClientRect();
					const at = el.matches("svg, .workspace-state, .tree-git-dot, .tab-dot, .badge:not(:empty)") ? (box.top + box.bottom) / 2 : wordMiddle(el);
					if (at !== null) middles.push([el.getAttribute("class") ?? el.tagName, at]);
					// A badge laid out as a row has its words in spans, measured themselves.
					if (el.matches(".badge:not(:empty)") && getComputedStyle(el).display !== "flex") middles.push([`words of ${el.className}`, wordMiddle(el)!]);
				}
				if (middles.length < 2) continue;
				measured++;
				const values = middles.map(([, at]) => at);
				const spread = Math.max(...values) - Math.min(...values);
				// Icons sit on whole pixels, letters where their font puts them: up to a pixel apart.
				if (spread > 1.1) uneven.push(`${selector}: ${spread.toFixed(1)}px (${middles.map(([name, at]) => `${name} ${(at - values[0]!).toFixed(1)}`).join(", ")})`);
			}
		};
		for (const selector of [".workspace", ".sidebar-head", ".group-row-title", ".group-row-line", ".usage-head", ".pane-head", ".files-head", ".tree-row"]) inspect(document, selector);
		sidebar.show("git");
		await until("the changes are listed", () => document.querySelector("#panel-host .git-section-head")?.getClientRects().length, 5000);
		for (const selector of [".git-section-head", ".git-row"]) inspect(document, selector);
		sidebar.show("files");
		expect(measured >= 8, `only ${measured} lines were measured`);
		expect(uneven.length === 0, `not on one middle: ${[...new Set(uneven)].join("; ")}`);
		return `${measured} lines: words, icons, dots and badges within 1.1px of one middle`;
	});

	await check("narrow-pane", async () => {
		// In a narrow pane the header keeps "+" and folds the rest into a menu; nothing sticks out of the pane.
		workspaces.switchTo(first);
		const pane = first.layout.el.querySelector<HTMLElement>(".pane")!;
		const shown = (selector: string) => [...pane.querySelectorAll<HTMLElement>(selector)].filter((el) => el.getClientRects().length > 0).length;
		const before = pane.getAttribute("style");
		try {
			Object.assign(pane.style, { flex: "none", width: "560px" });
			await sleep(100);
			expect(shown(".pane-wide") === 3 && shown(".pane-more") === 0, `a wide pane shows ${shown(".pane-wide")} buttons and ${shown(".pane-more")} menus`);
			Object.assign(pane.style, { width: "240px" });
			await sleep(100);
			expect(shown(".pane-wide") === 0 && shown(".pane-more") === 1, `a narrow pane shows ${shown(".pane-wide")} buttons and ${shown(".pane-more")} menus`);
			const more = pane.querySelector<HTMLButtonElement>(".pane-more")!;
			expect(more.getBoundingClientRect().right <= pane.getBoundingClientRect().right + 1, "the menu's button is cut off");
			more.click();
			const items = [...document.querySelectorAll(".menu .menu-item")].map((item) => item.textContent);
			expect(items.length === 3, `the menu lists ${JSON.stringify(items)}`);
			document.querySelector<HTMLElement>(".menu-backdrop")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
			await until("the menu closes", () => !document.querySelector(".menu"));
			return "buttons in a wide pane, a menu of three in a narrow one";
		} finally {
			document.querySelector(".menu-backdrop")?.remove();
			if (before === null) pane.removeAttribute("style");
			else pane.setAttribute("style", before);
		}
	});

	await check("accessibility", async () => {
		const active = () => document.activeElement as HTMLElement | null;
		const key = (target: EventTarget, init: KeyboardEventInit) => target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
		const done: string[] = [];

		// Search results are buttons: Tab reaches them, Enter opens one; Down from the box moves into them.
		sidebar.show("search");
		await sidebar.search.run(marker);
		const match = sidebar.search.el.querySelector<HTMLElement>(".search-match");
		expect(match?.tagName === "BUTTON", `search result is a ${match?.tagName}`);
		const matchHeight = match.getBoundingClientRect().height;
		expect(matchHeight >= 18 && matchHeight <= 24, `search result row is ${matchHeight}px tall`);
		const box = sidebar.search.el.querySelector<HTMLInputElement>("input")!;
		box.focus();
		key(box, { key: "ArrowDown" });
		expect(active() === match, "Down from the search box does not reach the first result");
		match.click(); // what Enter on a focused button does
		await until("result opens from the keyboard", () => layout.activeView?.path === "smoke-dir/smoke-renamed.md");
		closeFront();
		expect(sidebar.search.el.querySelector(".search-summary")?.getAttribute("role") === "status", "the search count is not a live region");
		done.push("search result is a button reached by Down");

		// Changes: buttons, Shift+Enter opens the file, and a redraw keeps the keyboard on the same file.
		sidebar.show("git");
		const gitRowNow = () => document.querySelector<HTMLElement>('#panel-host .git-row[data-path="smoke-dir/smoke-renamed.md"]');
		// The refresh started by show() redraws the list: wait for a row that is laid out.
		await until("changes panel", () => (gitRowNow()?.getBoundingClientRect().height ?? 0) > 0, 5000);
		const gitRow = gitRowNow()!;
		expect(gitRow.tagName === "BUTTON" && Math.round(gitRow.getBoundingClientRect().height) === 26, `change row is a ${gitRow.tagName}, ${gitRow.getBoundingClientRect().height}px tall`);
		gitRow.focus();
		sidebar.render();
		await workspaces.refreshGit(first);
		expect(active()?.dataset.path === "smoke-dir/smoke-renamed.md", `after a redraw the keyboard is on ${active()?.className}`);
		key(active()!, { key: "Enter", shiftKey: true });
		await until("Shift+Enter opens the file", () => layout.activeView?.kind !== "diff" && layout.activeView?.path === "smoke-dir/smoke-renamed.md");
		closeFront();
		sidebar.show("files");
		expect(document.getElementById("tab-files")!.getAttribute("aria-pressed") === "true", "the panel switcher does not say which is on");
		done.push("change row: Shift+Enter, focus kept over a redraw");

		// Workspace tabs and terminal rows take the keyboard and keep it over a redraw.
		for (const [selector, what] of [["#workspaces .workspace.active", "workspace tab"], ["#groups .group-row", "terminal row"]] as const) {
			const row = document.querySelector<HTMLElement>(selector);
			expect(row, `no ${what} (${selector})`);
			expect(row.tabIndex === 0, `the ${what} is not focusable`);
			row.focus();
			sidebar.render();
			expect(active()?.matches(selector), `a redraw dropped the keyboard from the ${what}`);
		}
		expect(document.querySelector("#workspaces .workspace.active")?.getAttribute("aria-current") === "true", "the workspace tab in front is not marked current");
		done.push("workspace tab and terminal row focusable, kept over a redraw");

		// Command palette: a combobox whose aria-activedescendant follows the arrows; Escape gives the keyboard back.
		const opener = document.getElementById("btn-settings")!;
		opener.focus();
		commandPalette([1, 2, 3].map((n) => ({ title: `smoke command ${n}`, run: () => {} })));
		const input = await until("palette", () => document.querySelector<HTMLInputElement>(".palette-input"));
		await until("palette rows", () => document.querySelectorAll(".palette-row").length === 3);
		const current = () => input.getAttribute("aria-activedescendant");
		const selectedId = () => document.querySelector(".palette-row.selected")?.id;
		expect(input.getAttribute("role") === "combobox" && current() === selectedId() && current() === "palette-option-0", `palette points at ${current()}`);
		key(input, { key: "ArrowDown" });
		expect(current() === "palette-option-1" && selectedId() === "palette-option-1", `after Down the palette points at ${current()}`);
		expect(document.getElementById("palette-option-1")?.getAttribute("aria-selected") === "true", "the option does not say it is selected");
		// A shortcut that closes what is behind the palette does nothing while it is open (Cmd+W typed into it closed the tab behind).
		const tabsBehind = layout.views().length;
		const closeChord = boot.platform === "darwin" ? { metaKey: true } : { ctrlKey: true, shiftKey: true };
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "w", code: "KeyW", bubbles: true, cancelable: true, ...closeChord }));
		expect(layout.views().length === tabsBehind && document.querySelector(".palette"), "the close-tab shortcut acted on the tab behind the open palette");
		key(input, { key: "Escape" });
		expect(!document.querySelector(".palette") && active() === opener, `after Escape the keyboard is on ${active()?.id || active()?.tagName}`);
		// ...and closes the tab in front once the palette is gone (the key is the close-tab shortcut: the check above was not empty).
		const scratch = await open("hello.py");
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "w", code: "KeyW", bubbles: true, cancelable: true, ...closeChord }));
		expect(!layout.views().includes(scratch), "the close-tab shortcut did not close the tab in front with no palette open");
		opener.focus();
		// A diff with no hunk (a binary file, a change of mode) says what git said instead of showing nothing.
		const { MAX_DIFF_ROWS, renderDiff } = await import("./viewers/diff");
		const binary = renderDiff("diff --git a/x.png b/x.png\nindex 1..2 100644\nBinary files a/x.png and b/x.png differ\n").textContent ?? "";
		expect(binary.includes("Binary files a/x.png and b/x.png differ"), `a binary diff shows "${binary}"`);
		expect(renderDiff("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n").querySelectorAll(".diff-row.add, .diff-row.del").length === 2, "a text diff lost its rows");
		// A huge diff (a generated file) draws a bounded number of rows and says the rest is left out.
		const huge = renderDiff(`@@ -0,0 +1,${MAX_DIFF_ROWS * 2} @@\n${"+x\n".repeat(MAX_DIFF_ROWS * 2)}`);
		const hugeRows = huge.querySelectorAll(".diff-row").length;
		expect(hugeRows <= MAX_DIFF_ROWS + 1 && (huge.lastElementChild?.textContent ?? "").includes("表示していません"), `a ${MAX_DIFF_ROWS * 2}-line diff drew ${hugeRows} rows`);
		done.push("palette activedescendant follows Down, focus returns");

		// Context menu: the keyboard moves in, arrows walk it, Escape gives it back.
		opener.focus();
		contextMenu(new MouseEvent("contextmenu", { clientX: 200, clientY: 200 }), [
			{ label: "smoke one", run: () => {} },
			"-",
			{ label: "smoke two", run: () => {} },
		]);
		expect(active()?.textContent === "smoke one", `the menu opened with the keyboard on ${active()?.textContent}`);
		key(window, { key: "ArrowDown" });
		expect(active()?.textContent === "smoke two", `Down moved to ${active()?.textContent}`);
		key(window, { key: "Home" });
		expect(active()?.textContent === "smoke one", `Home moved to ${active()?.textContent}`);
		key(window, { key: "Escape" });
		expect(!document.querySelector(".menu") && active() === opener, "Escape did not close the menu and give the keyboard back");
		done.push("menu arrows/Home/Escape");

		// The notification list is a modal dialog that takes the keyboard.
		opener.focus();
		workspaces.notifications.togglePanel();
		const dialog = await until("notification list", () => document.querySelector<HTMLElement>('.panel[role="dialog"][aria-modal="true"]'));
		expect(dialog.contains(active()), "the notification list did not take the keyboard");
		key(window, { key: "Escape" });
		expect(!document.querySelector(".panel-backdrop") && active() === opener, "closing the notification list did not give the keyboard back");
		done.push("notification list modal");

		// Settings: modal, Tab wraps, a clamped number is explained and keeps the keyboard.
		opener.click();
		const panel = await until("settings window", () => document.querySelector<HTMLElement>('.settings[aria-modal="true"]'));
		panel.querySelector<HTMLElement>('[data-page="terminal"]')!.click();
		const size = boot.config.terminal.fontSize;
		const field = () => panel.querySelector<HTMLInputElement>('input[aria-label="文字の大きさ"]')!;
		field().focus();
		field().value = "99";
		field().dispatchEvent(new Event("change", { bubbles: true }));
		expect(field().value === "32" && active() === field(), `typed 99: box shows ${field().value}, keyboard on ${active()?.getAttribute("aria-label")}`);
		const told = [...document.querySelectorAll(".toasts .toast")].some((el) => el.textContent?.includes("8〜32"));
		expect(told, "clamping the font size said nothing");
		const reset = panel.querySelector<HTMLElement>('[data-focus-key="terminal.fontSize:reset"]');
		expect(reset?.getAttribute("aria-label") === "文字の大きさを既定に戻す", `reset button is named "${reset?.getAttribute("aria-label")}"`);
		field().value = String(size);
		field().dispatchEvent(new Event("change", { bubbles: true }));
		const stops = [...panel.querySelectorAll<HTMLElement>("button, input")].filter((el) => !(el as HTMLButtonElement).disabled && el.getClientRects().length > 0);
		stops[stops.length - 1]!.focus();
		key(window, { key: "Tab" });
		expect(active() === stops[0], `Tab from the last control went to ${active()?.textContent}`);
		key(window, { key: "Escape" });
		await until("settings close", () => !document.querySelector(".settings"));
		expect(active() === opener, "closing the settings did not give the keyboard back");
		done.push("settings modal, Tab wraps, clamp explained");

		// A column edge moves with the arrow keys.
		const resizer = document.getElementById("sidebar-resizer")!;
		const sidebarEl = document.getElementById("sidebar")!;
		const width = sidebarEl.style.width;
		const before = sidebarEl.getBoundingClientRect().width;
		expect(resizer.tabIndex === 0 && resizer.getAttribute("role") === "separator", "the sidebar edge is not focusable");
		key(resizer, { key: "ArrowRight" });
		const after = sidebarEl.getBoundingClientRect().width;
		sidebarEl.style.width = width;
		expect(Math.round(after - before) === 16, `Right moved the sidebar edge by ${after - before}px`);
		done.push("resizer +16px");

		// Every built-in theme's dimmed text reads at 4.5:1 or more where it sits.
		const low = THEMES.filter((theme) => contrast(theme.colors.textMuted, theme.colors.surfaceRaised) < 4.5).map((theme) => theme.id);
		expect(low.length === 0, `dimmed text is below 4.5:1 in ${low.join(", ")}`);
		// The accent, built in or picked by hand: text on it, and the accent used as text, read at 4.5:1 or more.
		const accents = [...THEMES.map((theme) => ({ id: theme.id, accent: theme.colors.accent, colors: theme.colors })), ...["#1b3a8f", "#808080", "#ff0000", "#2a2a2a"].map((accent) => ({ id: accent, accent, colors: THEMES[0]!.colors }))];
		const weakAccents = accents
			.filter(({ accent, colors }) => {
				const surfaces = [colors.background, colors.surface, colors.surfaceRaised];
				const asText = readableOn(accent, surfaces);
				return contrast(onColor(accent), accent) < 4.5 || surfaces.some((surface) => contrast(asText, surface) < 4.5);
			})
			.map(({ id }) => id);
		expect(weakAccents.length === 0, `text on or in the accent is below 4.5:1 for ${weakAccents.join(", ")}`);
		// Every text of the group on screen reads at 4.5:1 or more on the row's own (translucent) fill, nothing thinned out.
		// (Read after the redraw that follows: a row taken before it is no longer in the page, and has no colours.)
		sidebar.render();
		// The fill as it ends up, not on its way there. (The wait comes first: a status meanwhile draws the rows anew.)
		await sleep(200);
		const activeRow = document.querySelector<HTMLElement>(".group-row.active");
		expect(activeRow, "the group on screen has no selected row");
		const pixel = h("canvas", { width: "1", height: "1" }).getContext("2d", { willReadFrequently: true })!;
		/** The colours laid over each other, as "#rrggbb" (color-mix() is not reported as rgb). */
		const over = (...colors: string[]) => {
			for (const color of colors) {
				pixel.fillStyle = color;
				pixel.fillRect(0, 0, 1, 1);
			}
			return `#${[...pixel.getImageData(0, 0, 1, 1).data].slice(0, 3).map((value) => value.toString(16).padStart(2, "0")).join("")}`;
		};
		const rowFill = [boot.config.theme.surface, getComputedStyle(activeRow!).backgroundColor];
		const thinned = [activeRow!, ...activeRow!.querySelectorAll<HTMLElement>("*")]
			.filter((el) => [...el.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim()))
			.filter((el) => {
				let opacity = 1;
				for (let at: HTMLElement | null = el; at && at !== activeRow!.parentElement; at = at.parentElement) opacity *= Number(getComputedStyle(at).opacity);
				const under = el === activeRow ? rowFill : [...rowFill, getComputedStyle(el).backgroundColor];
				return opacity < 1 || contrast(over(...under, getComputedStyle(el).color), over(...under)) < 4.5;
			})
			.map((el) => `"${el.textContent?.trim().slice(0, 20)}"`);
		expect(thinned.length === 0, `text in the selected group row reads below 4.5:1: ${thinned.join(", ")}`);
		// What is on screen, not only the formula: a link is drawn in the readable accent.
		const accentText = getComputedStyle(document.documentElement).getPropertyValue("--accent-text").trim().toLowerCase();
		const probe = document.body.appendChild(document.createElement("button"));
		probe.className = "link";
		probe.textContent = "probe";
		const [lr, lg, lb] = (getComputedStyle(probe).color.match(/[\d.]+/g) ?? []).map(Number);
		probe.remove();
		const linkColor = `#${[lr, lg, lb].map((v) => (v ?? 0).toString(16).padStart(2, "0")).join("")}`;
		const theme = boot.config.theme;
		expect(
			linkColor === accentText && accentText === readableOn(theme.accent, [theme.background, theme.surface, theme.surfaceRaised]).toLowerCase(),
			`a link is drawn in ${linkColor}, not the readable accent ${accentText}`,
		);
		expect(document.querySelector(".toasts")?.getAttribute("role") === "status", "toasts are not a live region");
		// A toast stays long enough to read: longer for a long message, up to a limit.
		const stays = [toastDuration("短い", "info"), toastDuration("短い", "error"), toastDuration("あ".repeat(90), "error"), toastDuration("あ".repeat(500), "error")];
		expect(stays.join() === "4000,6000,9000,15000", `toasts stay ${stays.join(", ")} ms (expected 4000, 6000, 9000, 15000)`);
		done.push("muted text, text on and in the accent >= 4.5:1; selected workspace text not thinned");
		return done.join("; ");
	});

	let second: { workspace: Workspace; terminal: TerminalTab } | null = null;

	await check("graph-refs", async () => {
		// The Graph is read again when only a ref moves (`git push` moves origin/main and changes no
		// file): the remote branch's mark used to stay on the old commit. Not when nothing changed.
		const status = await files.gitStatus();
		expect(typeof status.refs === "string" && status.refs !== "", `the status does not say where the refs point: ${JSON.stringify(status.refs)}`);
		expect((await files.gitStatus()).refs === status.refs, "the refs' digest differs between two reads with nothing changed");
		const { GitPanel } = await import("./git-panel");
		let reads = 0;
		const counted: typeof files = {
			...files,
			id: "smoke-graph",
			gitLog: async () => {
				reads++;
				return { repo: true, commits: [], hasMore: false };
			},
		};
		const panel = new GitPanel({ openDiff() {}, openCommitDiff() {}, openFile() {} });
		const beat = async (next: typeof status) => {
			panel.render(next, false, counted);
			await sleep(50);
			return reads;
		};
		const counts = [await beat(status), await beat({ ...status }), await beat({ ...status, refs: "moved" })];
		expect(counts.join() === "1,1,2", `the history was read ${counts.join(", ")} times after opening, no change, and a moved ref`);
		return "a moved ref alone reads the Graph again";
	});

	await check("palette-ime", async () => {
		// The picker's box keeps its height with a long list, and the Enter that
		// confirms an IME conversion (isComposing, or WebKit's keyCode 229 after
		// compositionend) does not choose (#78).
		let ran = 0;
		// Read through a function: expect() asserts, which would narrow the counter to 0.
		const chosen = () => ran;
		commandPalette(Array.from({ length: 200 }, (_, n) => ({ title: `smoke ime ${n}`, run: () => ran++ })));
		const input = await until("palette", () => document.querySelector<HTMLInputElement>(".palette-input"));
		await until("palette rows", () => document.querySelectorAll(".palette-row").length > 20);
		const list = document.querySelector<HTMLElement>(".palette-list")!;
		const height = input.getBoundingClientRect().height;
		expect(list.scrollHeight > list.clientHeight, "the list is not long enough to fill the palette");
		expect(height >= 42, `the box shrank to ${height}px with a long list (expected 42px)`);
		try {
			const enter = (init: KeyboardEventInit, keyCode?: number) => {
				const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init });
				if (keyCode !== undefined) Object.defineProperty(event, "keyCode", { value: keyCode });
				input.dispatchEvent(event);
			};
			enter({ isComposing: true });
			expect(chosen() === 0 && document.querySelector(".palette") !== null, "the Enter that confirms a conversion (isComposing) chose a command");
			enter({}, 229);
			expect(chosen() === 0 && document.querySelector(".palette") !== null, "the Enter that confirms a conversion (keyCode 229) chose a command");
			enter({});
			expect(chosen() === 1, `a plain Enter ran ${chosen()} commands (expected 1)`);
		} finally {
			if (document.querySelector(".palette")) input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		}
		await until("palette closed", () => !document.querySelector(".palette"));

		// The panels (notifications) have the same layout: their header keeps its height over a long list.
		const panel = document.createElement("div");
		panel.className = "panel";
		Object.assign(panel.style, { position: "fixed", left: "0", top: "0" });
		const head = document.createElement("header");
		head.className = "panel-head";
		head.textContent = "smoke";
		const panelList = document.createElement("div");
		panelList.className = "panel-list";
		for (let n = 0; n < 200; n++) {
			const row = document.createElement("div");
			row.className = "palette-row";
			row.textContent = `row ${n}`;
			panelList.append(row);
		}
		panel.append(head, panelList);
		document.body.append(panel);
		const headHeight = head.getBoundingClientRect().height;
		const panelOverflows = panelList.scrollHeight > panelList.clientHeight;
		panel.remove();
		expect(panelOverflows, "the panel's list is not long enough to fill it");
		expect(headHeight >= 38, `a panel's header shrank to ${headHeight}px with a long list (expected 38px)`);

		// The same Enter in the file tree's name box does not take the name, and
		// in the sidebar's search box does not search.
		const conversionEnter = () => new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true });
		workspaces.switchTo(first);
		sidebar.show("files");
		first.explorer.beginCreate("create-file", "");
		const name = await until("the tree's name box", () => first.explorer.el.querySelector<HTMLInputElement>(".tree-row.editing input"));
		name.value = "smoke-ime-name.md";
		name.dispatchEvent(conversionEnter());
		await sleep(100);
		const stillNaming = name.isConnected && first.explorer.el.querySelector(".tree-row.editing input") === name;
		name.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		await until("the name box closes", () => !first.explorer.el.querySelector(".tree-row.editing"));
		expect(stillNaming, "the Enter that confirms a conversion took the name in the file tree");
		expect(!(await files.tree("")).some((entry) => entry.name === "smoke-ime-name.md"), "the file was created by the Enter of a conversion");

		sidebar.show("search");
		const search = sidebar.search;
		const box = search.el.querySelector<HTMLInputElement>(".side-input")!;
		const run = search.run;
		let searches = 0;
		const searched = () => searches;
		search.run = async () => {
			searches++;
			return null;
		};
		try {
			box.dispatchEvent(conversionEnter());
			expect(searched() === 0, "the Enter that confirms a conversion searched in the sidebar");
			box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
			expect(searched() === 1, `a plain Enter searched ${searched()} times in the sidebar (expected 1)`);
		} finally {
			search.run = run;
			sidebar.show("files");
		}
		return `box ${Math.round(height)}px tall over a long list, a panel's header ${Math.round(headHeight)}px; the Enter of a conversion (isComposing, keyCode 229) is ignored, a plain Enter chooses; the file tree's name box and the sidebar's search box ignore it too`;
	});

	await check("shell-integration", async () => {
		// lsof's way of writing the shell's folder: Japanese as \xNN bytes when the app
		// has no UTF-8 locale (opened from Finder), a doubled backslash, "^A" kept as it is.
		const lsofNames: [string, string][] = [
			["/u/\\xe3\\x82\\xbd\\xe3\\x83\\x95\\xe3\\x83\\x88", "/u/ソフト"],
			["/u/ソフト/a\\\\b", "/u/ソフト/a\\b"],
			["/u/x^Ay", "/u/x^Ay"],
		];
		for (const [printed, real] of lsofNames) expect(unescapeLsof(printed) === real, `lsof's "${printed}" was read as "${unescapeLsof(printed)}", not "${real}"`);
		// What the main process reads the shells' folders from (lsof -Fpn), as one listing.
		const listed = parseLsof(`p101\nfcwd\nn${lsofNames[0]![0]}\np202\nfcwd\nn${lsofNames[1]![0]}\n`);
		expect(listed.get(101)?.[0] === lsofNames[0]![1] && listed.get(202)?.[0] === lsofNames[1]![1], `lsof's listing was read as ${JSON.stringify([...listed])}`);
		second = workspaces.create(boot.root);
		const shell = second.terminal;
		await withTimeout(shell.whenReady, 30_000, "second pty ready");
		if (isWindows) {
			// See src/bun/process-info.ts: no process inspection on Windows, so
			// the shell's own OSC 9;9 (Windows Terminal style) is the only way the
			// working directory reaches verTerm. (On macOS the next `ps`/`lsof` poll
			// overrides a reported directory, so this is only checked here.)
			const report = (path: string) => `Write-Host -NoNewline "$([char]27)]9;9;${path}$([char]7)"\r`;
			await sleep(400);
			shell.send(report(`${boot.root.path}\\docs`));
			await until("cwd follows OSC 9;9", () => /[\\/]docs$/.test(shell.status?.cwdPath ?? ""));
			shell.send(report(boot.root.path));
			return "working directory follows OSC 9;9 from the shell (no `cd` tracking on Windows)";
		}
		await sleep(400);
		shell.send("cd docs\r");
		await until("cwd follows cd", () => shell.status?.cwd?.endsWith("/samples/docs"));
		expect(shell.title.endsWith("/samples/docs"), `tab title is "${shell.title}"`);
		// Other apps read the window's title: it names the active terminal's folder.
		let windowTitle = "";
		for (const deadline = Date.now() + 5_000; Date.now() < deadline; await sleep(150)) {
			windowTitle = (await api.windowTitle()).title;
			if (windowTitle.endsWith("/samples/docs — verTerm")) break;
		}
		expect(windowTitle.endsWith("/samples/docs — verTerm"), `window title is "${windowTitle}"`);
		shell.send("cd /\r");
		await until("workspace re-roots outside its folder", () => second!.workspace.root.path === "/");
		// Outside a repository the tree is the shell's own directory, also one level down.
		shell.send("cd /usr\r");
		await until("tree follows into a plain subfolder", () => second!.workspace.root.path === "/usr");
		// From "/", entering a repository re-roots on the repository.
		shell.send(`cd '${boot.root.path}'\r`);
		await until("workspace follows into the repository", () => boot.root.path.startsWith(second!.workspace.root.path) && second!.workspace.root.path !== "/");
		expect(second.workspace.root.branch !== null, "the repository's branch is not shown after entering it");
		return `tab title, window title and sidebar follow cd; leaving the folder re-rooted the tree to "/" and back to ${second.workspace.root.name}`;
	});

	await check("sidebar-info", async () => {
		expect(second, "no second workspace");
		if (isWindows) return "skipped on Windows (no process / port inspection)";
		const shell = second.terminal;
		// A server that stops by itself after 30 s: a run cut short (the kill below never sent) leaves
		// nothing holding the port, which made every later run time out here. Started as the job itself
		// (no subshell), so `kill %1` stops it. If it cannot start (the port taken), it prints a mark
		// (computed, so the typed line never matches) and the check says why.
		const serve = "import http.server,threading,sys; sys.excepthook=lambda *a: print('sidebar-port-busy-'+str(6*7)); s=http.server.HTTPServer(('127.0.0.1',39411),http.server.SimpleHTTPRequestHandler); threading.Timer(30,s.shutdown).start(); s.serve_forever()";
		// Its request log (stderr) is dropped; the mark goes to the terminal.
		shell.send(`python3 -c "${serve}" 2>/dev/null &\r`);
		try {
			// Longer than the port lookup's 10 s (PORTS_MS): the sleep is still running when the port shows.
			shell.send("sleep 30\r");
			await until("foreground process", () => shell.status?.process === "sleep");
			const ports = await until("listening port", () => {
				expect(!shell.output().includes("sidebar-port-busy-42"), "port 39411 is taken by another process (a server left by an earlier run?): `lsof -nP -iTCP:39411 -sTCP:LISTEN` shows which");
				return shell.status?.ports.includes(39411) ? shell.status.ports : null;
			});
			const row = rowOf(shell)?.textContent ?? "";
			expect(row.includes("sleep") && row.includes("実行中"), `the terminal's row shows "${row}"`);
			expect(row.includes(":39411"), "port is not listed in the sidebar");
			expect(row.includes(second.workspace.root.branch ?? "\0"), "branch is not listed in the sidebar");
			return `row shows "sleep" and "実行中", branch ${second.workspace.root.branch}, ports ${ports.map((port) => `:${port}`).join(" ")}`;
		} finally {
			shell.send("\x03");
			await sleep(300);
			shell.send("kill %1\r");
		}
	});

	await check("cwd-while-busy", async () => {
		// The shell's directory is looked up once for each new command, even while
		// one runs: `cd` between two commands (no prompt in between) is followed
		// without waiting for the second to end.
		expect(second, "no second workspace");
		if (isWindows) return "skipped on Windows (no process inspection)";
		const shell = second.terminal;
		shell.send(`d=$(mktemp -d ./cwdbusy.XXXXXX) && echo "cwd-busy-$d-start" && sleep 3 && cd "$d" && sleep 15\r`);
		try {
			const name = await until("the folder made", () => shell.output().match(/cwd-busy-\.\/(cwdbusy\.\w+)-start/)?.[1] ?? null, 10_000);
			await until("the second command's directory", () => (shell.status?.cwdPath ?? "").endsWith(`/${name}`), 20_000);
			expect(shell.status?.process === "sleep", `the second command is not running (${shell.status?.process})`);
			return `followed \`cd ${name}\` while \`sleep\` ran (${shell.status?.cwd})`;
		} finally {
			shell.send("\x03");
			await sleep(300);
			shell.send("case $PWD in */cwdbusy.*) cd ..;; esac; rmdir ./cwdbusy.* 2>/dev/null\r");
			await sleep(300);
		}
	});

	await check("groups", async () => {
		// A workspace holds groups: each a screen of its own (split panes, each with its tabs) and a row in
		// the sidebar. Opening a tab or splitting a pane stays inside the group; only a new group adds a row.
		workspaces.switchTo(first);
		const rows = () => [...document.querySelectorAll<HTMLElement>("#groups .group-row")];
		const drawn = (count: number) => until(`${count} group row(s)`, () => rows().length === count && first.groups.length === count);
		const one = first.group;
		// What is open now stays as it is: the checks after this one go on from it.
		const kept = new Set(one.layout.views());
		const terminalsBefore = workspaces.terminals(first).length;
		await drawn(1);
		const key = (code: string, text: string, extra: KeyboardEventInit = {}) =>
			window.dispatchEvent(new KeyboardEvent("keydown", { key: text, code, metaKey: isMac, ctrlKey: !isMac, shiftKey: !isMac, bubbles: true, cancelable: true, ...extra }));
		const done: string[] = [];
		let restoreFailed: string | null = null;
		try {
			// ⌘T: another tab in the focused pane, not another row.
			const tabsBefore = one.layout.tabCount;
			key("KeyT", "t");
			expect(one.layout.tabCount === tabsBefore + 1 && first.groups.length === 1, `a new tab gave ${one.layout.tabCount - tabsBefore} tab(s) and ${first.groups.length} group(s)`);
			const newTab = one.layout.activeView;
			// A tab of the focused pane by its number: ⌘ (and ⌃, as before) on macOS, Alt elsewhere; 9 is the last.
			const tabNumber = (digit: string, extra: KeyboardEventInit) =>
				window.dispatchEvent(new KeyboardEvent("keydown", { key: digit, code: `Digit${digit}`, bubbles: true, cancelable: true, ...extra }));
			// Counted along the pane's own strip: the checks before this one left several tabs in it, the tab
			// that was in front need not be its first, and a new tab opens next to that one, not at the end.
			const strip = one.layout.focusedViews();
			expect(strip.length >= 2 && strip.includes(newTab!), `the new tab is not in the focused pane's strip of ${strip.length}`);
			tabNumber("1", isMac ? { metaKey: true } : { altKey: true });
			expect(one.layout.activeView === strip[0] && first.groups.length === 1, "the number key did not select the first tab of the pane");
			tabNumber("9", isMac ? { ctrlKey: true } : { altKey: true });
			expect(one.layout.activeView === strip[strip.length - 1], "the number 9 did not select the last tab of the pane");
			// Back to the new tab, as the rest of this check goes on from it.
			if (newTab) one.layout.revealView(newTab);
			one.layout.split("row");
			await sleep(100);
			expect(rows().length === 1, `a new tab and a split made ${rows().length} rows`);
			done.push("a new tab and a split stay in the group");

			// ⌃⌘N: a new group, on screen in place of the first, whose terminals keep running behind it.
			key("KeyN", "n", isMac ? { ctrlKey: true } : {});
			await drawn(2);
			const two = first.group;
			expect(two !== one && first.groups.indexOf(two) === 1, "the new group is not the one on screen, after the first");
			expect(one.layout.el.hidden && !two.layout.el.hidden, "the new group's panes are not shown in place of the first's");
			expect(two.layout.tabCount === 1 && two.layout.activeView?.kind === "terminal", "the new group does not start with one terminal");
			expect(rows()[1]!.classList.contains("active") && !rows()[0]!.classList.contains("active"), "the row of the group on screen is not the selected one");
			const behind = workspaces.groupTerminals(one)[0]!;
			const mark = `group-bg-${Date.now().toString(36)}`;
			behind.send(`echo ${mark.replace("-", "-''")}\r`);
			await until("a terminal of the group behind still runs", () => behind.output().includes(mark));
			done.push("a new group shows in place of the first, which keeps running");

			// Its row: pressing it shows the group; the number keys and ⌃⌘↑ / ⌃⌘↓ do too.
			rows()[0]!.click();
			expect(first.group === one && !one.layout.el.hidden && two.layout.el.hidden, "pressing a row did not show its group");
			key("Digit2", "2", isMac ? { ctrlKey: true } : {});
			expect(first.group === two, "the number key did not select the second group");
			// ⌘⇧ and a number (Ctrl+Shift+Alt elsewhere) pick a workspace, not a group.
			const place = workspaces.list.indexOf(first);
			if (place < 8) {
				key(`Digit${place + 1}`, String(place + 1), isMac ? { shiftKey: true } : { altKey: true });
				expect(workspaces.current === first && first.group === two, "⌘⇧ and the workspace's number changed the group, or another workspace came in front");
			}
			const arrow = (name: "ArrowUp" | "ArrowDown", move = false) =>
				window.dispatchEvent(new KeyboardEvent("keydown", { key: name, code: name, ctrlKey: true, metaKey: isMac, shiftKey: isMac ? move : true, bubbles: true, cancelable: true }));
			arrow("ArrowUp");
			expect(first.group === one, "the shortcut did not go to the previous group");
			arrow("ArrowDown");
			expect(first.group === two, "the shortcut did not go to the next group");
			// Typed in the terminal (Ctrl+Shift+↑ on Windows/Linux, which a text field keeps for itself), it still switches.
			const typedIn = workspaces.groupTerminals(two)[0]?.inputElement();
			expect(typedIn, "the new group's terminal has no input element");
			typedIn.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", code: "ArrowUp", ctrlKey: true, metaKey: isMac, shiftKey: !isMac, bubbles: true, cancelable: true }));
			expect(first.group === one, "the shortcut typed in the terminal did not go to the previous group");
			arrow("ArrowDown");
			done.push("row, number key and ⌃⌘↑↓ switch groups, from the terminal too");

			// A name of the user's own: a double click on the row, typed, Enter. Esc leaves it as it was; an empty one goes back to the tab's name.
			const named = async (text: string, end: "Enter" | "Escape") => {
				rows()[1]!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
				const input = await until("the name can be typed in the row", () => document.querySelector<HTMLInputElement>("#groups .name-input"));
				expect(document.activeElement === input, "the box for the name does not have the keyboard");
				const height = rows()[1]!.getBoundingClientRect().height;
				expect(Math.round(height) === Math.round(rows()[0]!.getBoundingClientRect().height), `the row being named is ${Math.round(height)}px tall, the other ${Math.round(rows()[0]!.getBoundingClientRect().height)}px`);
				input.value = text;
				// Windows/Linux: Ctrl+Shift+arrow in a field extends the selection; it is not the group switch there.
				if (!isMac) {
					const front = first.group;
					input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", code: "ArrowUp", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
					expect(first.group === front && document.querySelector("#groups .name-input") === input, "Ctrl+Shift+↑ typed in the name switched groups");
				}
				// A redraw while typing (a terminal reports something) leaves the box alone.
				sidebar.render();
				expect(document.querySelector("#groups .name-input") === input && input.value === text, "a redraw took the name being typed away");
				input.dispatchEvent(new KeyboardEvent("keydown", { key: end, bubbles: true, cancelable: true }));
				await until("the box is gone", () => !document.querySelector("#groups .name-input"));
				// Ended from the keyboard: it is on the row again, not nowhere.
				expect(document.activeElement === rows()[1], `after ${end} the keyboard is on ${(document.activeElement as HTMLElement | null)?.className || document.activeElement?.tagName}`);
			};
			await named("レビュー", "Enter");
			expect(two.name === "レビュー" && rows()[1]!.querySelector(".group-row-name")?.textContent === "レビュー", `the group is named ${JSON.stringify(two.name)}, its row says "${rows()[1]!.textContent}"`);
			await named("ちがう名前", "Escape");
			expect(two.name === "レビュー", `Esc changed the name to ${JSON.stringify(two.name)}`);
			done.push("named by a double click, Esc keeps the old name");

			// Reordered by dragging a row, and saved with the session: every group, its name, and which was on screen.
			const from = rows()[1]!.getBoundingClientRect();
			const onto = rows()[0]!.getBoundingClientRect();
			rows()[1]!.dispatchEvent(pointer("mousedown", from.left + 40, from.top + 10));
			window.dispatchEvent(pointer("mousemove", from.left + 40, from.top - 20));
			window.dispatchEvent(pointer("mousemove", onto.left + 40, onto.top + 4));
			const line = document.querySelector<HTMLElement>(".drag-marker:not([hidden])")?.getBoundingClientRect();
			expect(line && line.height <= 3 && Math.abs(line.top - onto.top) < 8, "dragging a group row shows no line above the first row");
			window.dispatchEvent(pointer("mouseup", onto.left + 40, onto.top + 4));
			rows()[0]?.dispatchEvent(pointer("click", onto.left + 40, onto.top + 4)); // the click that ends the drag
			expect(first.groups[0] === two && first.group === two, `dropping the second row above the first gave ${first.groups.indexOf(two)}, with group ${first.groups.indexOf(first.group)} on screen`);
			await sleep(50);
			const saved = workspaces.snapshot()[workspaces.list.indexOf(first)]!;
			expect(saved.groups?.length === 2 && saved.groups[0]!.name === "レビュー" && saved.groups[1]!.name === null && saved.activeGroup === 0, `the session keeps ${JSON.stringify(saved.groups?.map((group) => group.name))}, on screen ${saved.activeGroup}`);
			expect(JSON.stringify(saved.layout) === JSON.stringify(saved.groups[0]!.layout), "the session's own layout is not the group on screen");
			if (isMac) {
				arrow("ArrowDown", true);
				expect(first.groups[1] === two, "the shortcut did not move the group down");
			} else workspaces.moveGroup(first, two, 1);
			done.push("reordered by dragging, saved with the session");

			// A notice from a group behind: its tab is marked in the bar's count, and jumping to it shows the group.
			workspaces.switchGroup(first, one);
			workspaces.notice(first, two.layout.activeView!, "", "group-notice");
			await until("the row of the group behind shows the notice", () => rows()[1]?.querySelector(".group-row-detail.notice")?.textContent?.includes("group-notice"));
			expect(workspaces.notifications.jumpToUnread() && first.group === two, "jumping to the notice did not show its group");
			done.push("a notice from a group behind leads to it");

			// Reopened as saved: a workspace made from that session has both groups again.
			const again = workspaces.create(boot.root, undefined, undefined, { groups: saved.groups!.map((group) => ({ name: group.name, layout: group.layout })), active: saved.activeGroup! }).workspace;
			try {
				expect(again.groups.length === 2 && again.groups[0]!.name === "レビュー" && again.group === again.groups[0], `restored ${again.groups.length} group(s), named ${JSON.stringify(again.groups.map((group) => group.name))}`);
				expect(again.groups.every((group) => group.layout.tabCount >= 1), "a restored group has no tab");
				expect(again.groups.filter((group) => !group.layout.el.hidden).length === 1, "more than one group of the restored workspace is on screen");
			} finally {
				workspaces.close(again);
				workspaces.switchTo(first);
			}
			done.push("restored from a saved session");

			// Closed by the button of its row (⌃⌘W does the same): the one beside it takes the screen.
			workspaces.switchGroup(first, two);
			rows()[first.groups.indexOf(two)]!.querySelector<HTMLElement>(".group-row-close")!.click();
			if (first.groups.includes(two)) rows()[first.groups.indexOf(two)]!.querySelector<HTMLElement>(".group-row-close")!.click(); // a shell still starting counts as running: asked twice
			await drawn(1);
			expect(first.group === one && !one.layout.el.hidden, "closing the group on screen did not show the one beside it");
			expect(!document.body.contains(two.layout.el), "the closed group's panes are still in the page");
			done.push("closed by its row's button");
		} finally {
			for (const group of [...first.groups]) if (group !== one) workspaces.closeGroup(first, group);
			workspaces.switchGroup(first, one);
			for (const view of one.layout.views()) if (!kept.has(view)) one.layout.closeView(view);
			// Not thrown here, so that a failure in the checks above is the one reported.
			await until("the first group is as it was", () => workspaces.terminals(first).length === terminalsBefore && first.groups.length === 1, 10_000).catch((error: Error) => {
				restoreFailed = error.message;
			});
		}
		// The checks after this one go on from here: say so when it was not put back.
		if (restoreFailed) throw new Error(`${restoreFailed} (${workspaces.terminals(first).length} terminals, ${terminalsBefore} before; ${first.groups.length} groups)`);
		return done.join("; ");
	});

	await check("workspace-order", async () => {
		expect(second, "no second workspace");
		const original = [...workspaces.list];
		const name = (workspace: Workspace) => original.indexOf(workspace);
		const order = () => workspaces.list.map(name).join(",");
		const rows = () => [...document.querySelectorAll<HTMLElement>("#workspaces .workspace")];
		const rendered = (what: string) => until(what, () => rows().length === workspaces.list.length && rows().every((row, index) => row.textContent?.includes(workspaces.list[index]!.root.name || workspaces.list[index]!.root.display)));
		const active = workspaces.current;
		try {
			// Drag the last tab before the first: the marker shows the gap, the drop moves it there.
			const last = workspaces.list[workspaces.list.length - 1]!;
			const from = rows()[rows().length - 1]!.getBoundingClientRect();
			const onto = rows()[0]!.getBoundingClientRect();
			rows()[rows().length - 1]!.dispatchEvent(pointer("mousedown", from.left + 40, from.top + 10));
			window.dispatchEvent(pointer("mousemove", from.left + 10, from.top + 10));
			window.dispatchEvent(pointer("mousemove", onto.left + 4, onto.top + 10));
			const marker = document.querySelector<HTMLElement>(".drag-marker");
			const line = marker && !marker.hidden ? marker.getBoundingClientRect() : null;
			expect(document.querySelector(".drag-ghost") && line, "dragging a workspace tab shows no drop marker");
			expect(line.width <= 3 && Math.abs(line.left - onto.left) < 8, `the drop marker is at ${Math.round(line.left)} (${Math.round(line.width)}px wide), the first tab at ${Math.round(onto.left)}`);
			await shot("workspace-drag");
			window.dispatchEvent(pointer("mouseup", onto.left + 4, onto.top + 10));
			rows()[0]?.dispatchEvent(pointer("click", onto.left + 4, onto.top + 10)); // the click that ends the drag
			expect(workspaces.list[0] === last, `dropping the last tab before the first gave order ${order()}`);
			expect(workspaces.current === active, "the click that ends a drag switched workspaces");
			expect(!document.querySelector(".drag-ghost, .drag-marker"), "the drag marker was left behind");
			expect(workspaces.snapshot()[0]!.root === last.root.path, "the saved session does not follow the new order");
			await rendered("tabs follow the new order");
			const dragged = order();

			// Esc cancels: nothing moves, and the release is not a click on the tab under it.
			const left = rows()[0]!.getBoundingClientRect();
			const right = rows()[rows().length - 1]!.getBoundingClientRect();
			rows()[0]!.dispatchEvent(pointer("mousedown", left.left + 40, left.top + 10));
			window.dispatchEvent(pointer("mousemove", left.left + 70, left.top + 10));
			window.dispatchEvent(pointer("mousemove", right.right - 4, right.top + 10));
			pressEscape();
			expect(!document.querySelector(".drag-ghost, .drag-marker"), "Esc left the drag marker on screen");
			window.dispatchEvent(pointer("mouseup", right.right - 4, right.top + 10));
			rows()[rows().length - 1]?.dispatchEvent(pointer("click", right.right - 4, right.top + 10));
			expect(order() === dragged, `Esc did not cancel the drag: order ${dragged} -> ${order()}`);
			expect(workspaces.current === active, "releasing a cancelled drag switched workspaces");

			// Released outside the window (its mouseup never comes): the next move without the button ends the drag, dropping nothing.
			const head = rows()[0]!.getBoundingClientRect();
			const end = rows()[rows().length - 1]!.getBoundingClientRect();
			rows()[0]!.dispatchEvent(pointer("mousedown", head.left + 40, head.top + 10));
			window.dispatchEvent(pointer("mousemove", end.right - 4, end.top + 10));
			window.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: end.right - 4, clientY: end.top + 10, buttons: 0 }));
			expect(!document.querySelector(".drag-ghost, .drag-marker"), "a drag released outside the window left its marker");
			window.dispatchEvent(pointer("mouseup", end.right - 4, end.top + 10));
			expect(order() === dragged, `a drag released outside the window moved a workspace: ${dragged} -> ${order()}`);

			// Pressing the button in a tab (close) is a click, never a drag.
			const button = rows()[0]!.querySelector<HTMLElement>("button")!;
			const spot = button.getBoundingClientRect();
			button.dispatchEvent(pointer("mousedown", spot.left + 2, spot.top + 2));
			window.dispatchEvent(pointer("mousemove", spot.left + 62, spot.top + 2));
			const fromButton = !!document.querySelector(".drag-ghost");
			window.dispatchEvent(pointer("mouseup", spot.left + 62, spot.top + 2));
			expect(!fromButton, "pressing a button in a workspace tab started a drag");

			// A strip wider than the bar scrolls while a tab is held near its right end, and says what it hides.
			const list = document.getElementById("workspaces")!;
			const overflow = document.getElementById("workspace-overflow")!;
			expect(overflow.hidden, `with every tab in view the bar still says "${overflow.textContent}"`);
			const tabWidth = rows()[0]!.getBoundingClientRect().width;
			Object.assign(list.style, { flex: "none", width: `${Math.round(tabWidth + 20)}px` });
			try {
				list.scrollLeft = 0;
				await until("the bar says how many tabs are out of view", () => !overflow.hidden && overflow.textContent?.includes(`ほか ${rows().length - 1}`));
				const box = list.getBoundingClientRect();
				rows()[0]!.dispatchEvent(pointer("mousedown", box.left + 40, box.top + 10));
				// Held there until the strip is scrolled to its end: the first tab can then
				// only land after the last one, so the line has to be drawn.
				let last = -1;
				for (let step = 0; step < 80 && list.scrollLeft !== last; step++) {
					last = list.scrollLeft;
					window.dispatchEvent(pointer("mousemove", box.right - 6, box.top + 10));
				}
				const scrolled = list.scrollLeft;
				const line = document.querySelector<HTMLElement>(".drag-marker:not([hidden])")?.getBoundingClientRect();
				pressEscape();
				window.dispatchEvent(pointer("mouseup", box.right - 6, box.top + 10));
				expect(scrolled > 0, "holding a dragged tab at the right end of the strip did not scroll it");
				expect(line, "no drop line after the last tab with the strip scrolled to its end");
				expect(line.left >= box.left - 1 && line.right <= box.right + 1, `the drop line (${Math.round(line.left)}..${Math.round(line.right)}) was drawn outside the strip (${Math.round(box.left)}..${Math.round(box.right)})`);
				// The button after the strip brings a tab that is out of view into it.
				list.scrollLeft = 0;
				await sleep(50); // past the moment in which the click that ends a drag is swallowed
				overflow.click();
				expect(list.scrollLeft > 0, "the button for the tabs out of view did not scroll the strip");

				// A tab out of view whose terminal waits for the user is counted on the button, and is the one
				// it goes to first, past a nearer tab that does not wait. A third workspace makes the nearer one.
				const waiter = second.workspace;
				const kept = second.terminal.status;
				expect(kept, "the second workspace's terminal has reported no status yet");
				const at = workspaces.list.indexOf(waiter);
				const extra = workspaces.create(boot.root).workspace;
				try {
					workspaces.move(waiter, workspaces.list.length - 1);
					workspaces.move(extra, 1);
					workspaces.switchTo(workspaces.list[0]!);
					const waitingState = { agent: "claude", state: "waiting", since: Date.now() } as const;
					const waitingTerminal = second.terminal;
					waitingTerminal.status = { ...kept, agentState: waitingState };
					sidebar.render();
					list.scrollLeft = 0;
					// The real shell may report its status meanwhile and replace the one set here: set it again until the
					// tab says it waits, and click in the same turn as that check, before another report can come in.
					await until("the button counts the hidden tab that waits", () => {
						if (waitingTerminal.status?.agentState?.state !== "waiting") {
							waitingTerminal.status = { ...waitingTerminal.status!, agentState: waitingState };
							sidebar.render();
						}
						return overflow.textContent === "ほか 2 · 待ち 1" && tabOf(workspaces, waiter)?.dataset.state === "waiting";
					}).catch((error: Error) => {
						throw new Error(`${error.message} (it says "${overflow.textContent}")`);
					});
					overflow.click();
					const strip = list.getBoundingClientRect();
					const waiting = tabOf(workspaces, waiter)!.getBoundingClientRect();
					expect(waiting.left >= strip.left - 1 && waiting.right <= strip.right + 1, `the button did not go to the tab that waits (${Math.round(waiting.left)}..${Math.round(waiting.right)}, strip ${Math.round(strip.left)}..${Math.round(strip.right)})`);
					// A wheel turned up and down moves the strip sideways.
					list.scrollLeft = 0;
					const wheel = new WheelEvent("wheel", { deltaY: 120, bubbles: true, cancelable: true });
					list.dispatchEvent(wheel);
					expect(list.scrollLeft > 0 && wheel.defaultPrevented, `a wheel turn did not move the strip sideways (scrolled ${list.scrollLeft}px)`);
				} finally {
					second.terminal.status = kept;
					workspaces.close(extra);
					workspaces.move(waiter, at);
					sidebar.render();
				}
			} finally {
				list.style.flex = "";
				list.style.width = "";
				list.scrollLeft = 0;
			}
			await until("the bar stops saying tabs are out of view", () => overflow.hidden);
			expect(order() === dragged, `holding a tab at the edge and cancelling changed the order to ${order()}`);

			// Every tab is one size and every terminal row one height, whatever each has to say: one workspace
			// is given the most there is to show (a long name, a terminal waiting with a long request, a long
			// branch and folder, many ports) and measured against the plain ones. Drawn and measured in one go,
			// before the terminal's next real report replaces what was put in.
			const full = second.workspace;
			const shell = second.terminal;
			const before = { status: shell.status, root: full.root, name: full.group.name };
			const long = (text: string) => text.repeat(12);
			let sizes: Set<string>;
			try {
				full.root = { ...full.root, name: long("a-very-long-folder-name-"), branch: long("feat/a-very-long-branch-") };
				full.group.name = long("とても長いグループの名前 ");
				shell.status = {
					cwd: long("/a/long/folder"),
					cwdPath: full.root.path,
					root: full.root,
					process: long("a-long-command-"),
					agent: "claude",
					busy: true,
					agentState: { agent: "claude", state: "waiting", since: Date.now(), detail: long("とても長い依頼の文です。"), asking: true },
					agentSession: null,
					ports: [3000, 3001, 3002, 5173, 8000, 8080, 8888, 9000],
				};
				workspaces.switchTo(full);
				sidebar.render();
				const fullRow = rowOf(shell);
				expect(fullRow, "the terminal given much to show has no row");
				expect(fullRow.querySelector(".group-row-detail.asking") && fullRow.querySelectorAll(".chip").length === 8, "the row was not drawn with what the terminal was given to show");
				expect(tabOf(workspaces, full)?.querySelector(".workspace-badge")?.textContent === "待ち 1", "the tab was not drawn with its waiting count");
				const box = (el: Element) => el.getBoundingClientRect();
				const rowHeights = new Set([Math.round(box(fullRow).height)]);
				// Where the state ends and the lines begin does not move with their length either.
				const stateEnds = new Set([Math.round(box(fullRow).right - box(fullRow.querySelector(".group-row-state")!).right)]);
				workspaces.switchTo(workspaces.list.find((each) => each !== full)!);
				sidebar.render();
				for (const row of document.querySelectorAll("#groups .group-row")) {
					rowHeights.add(Math.round(box(row).height));
					stateEnds.add(Math.round(box(row).right - box(row.querySelector(".group-row-state")!).right));
				}
				expect(rowHeights.size === 1, `a terminal row with much to show and one with little differ in height: ${[...rowHeights].join(", ")}px`);
				expect(stateEnds.size === 1, `the state does not end at the same place in every terminal row: ${[...stateEnds].join(", ")}px from the right`);
				sizes = new Set(rows().map((row) => `${Math.round(box(row).width)}x${Math.round(box(row).height)}`));
				expect(sizes.size === 1, `workspace tabs differ in size: ${[...sizes].join(", ")}`);
				// The waiting count's slot is at the same place in every tab, filled or empty.
				const slots = new Set(rows().map((row) => `${Math.round(box(row.querySelector(".workspace-badge")!).left - box(row).left)}+${Math.round(box(row.querySelector(".workspace-badge")!).width)}`));
				expect(slots.size === 1, `the waiting count is not at one place in every tab: ${[...slots].join(", ")}`);
			} finally {
				shell.status = before.status;
				full.root = before.root;
				full.group.name = before.name;
				workspaces.switchTo(last);
				sidebar.render();
			}


			// The keyboard: ⌃⌘→ / ⌃⌘← go to the next and the previous workspace (Ctrl+Shift+→ / ← elsewhere),
			// and with ⇧ they move the one in front along the strip.
			workspaces.switchTo(last);
			const arrow = (key: "ArrowLeft" | "ArrowRight", move = false) =>
				window.dispatchEvent(new KeyboardEvent("keydown", { key, code: key, ctrlKey: true, metaKey: isMac, shiftKey: isMac ? move : true, bubbles: true, cancelable: true }));
			arrow("ArrowRight");
			expect(workspaces.current === workspaces.list[1], `the shortcut did not go to the next workspace (now at ${workspaces.list.indexOf(workspaces.current)})`);
			arrow("ArrowLeft");
			expect(workspaces.current === last, `the shortcut did not go back to the previous workspace (now at ${workspaces.list.indexOf(workspaces.current)})`);
			if (isMac) {
				arrow("ArrowRight", true);
				expect(workspaces.list[1] === last, `the shortcut did not move the workspace right: order ${order()}`);
				arrow("ArrowLeft", true);
				arrow("ArrowLeft", true); // already the first: stays there
			} else {
				// Ctrl+Shift+Alt+arrows are the moves between panes there (docs/platforms.md): no key moves a workspace by default.
				workspaces.move(last, 1);
				expect(workspaces.list[1] === last, `the workspace did not move right: order ${order()}`);
				workspaces.move(last, 0);
			}
			expect(workspaces.list[0] === last, `the workspace did not move back left: order ${order()}`);
			await rendered("tabs follow the move");
			return `dragged the last of ${original.length} workspaces to the front (${dragged}), Esc and a release outside the window cancelled a drag, a button press is not a drag, the strip scrolls at its end and says how many tabs it hides, every tab is ${[...sizes][0]}, the shortcuts went to the next workspace and back${isMac ? " and moved it right and back" : ""}`;
		} finally {
			for (const [index, workspace] of original.entries()) workspaces.move(workspace, index);
			workspaces.switchTo(active);
		}
	});

	await check("agent-state", async () => {
		expect(second, "no second workspace");
		const shell = second.terminal;
		// What ~/.verterm/agent-hook.sh prints from an agent's hook; `sleep` stands in for the agent.
		// "running", then "waiting", then malformed reports (another marker,
		// a name with a space, an unknown state), which must change nothing.
		const reports = ["verterm-agent;claude;running", "verterm-agent;claude;waiting", "other-agent;claude;done", "verterm-agent;x y;running", "verterm-agent;claude;bogus"];
		const report =
			isWindows
				? `Write-Host -NoNewline "${reports.map((each) => `$([char]27)]7777;${each}$([char]7)`).join("")}"; Start-Sleep 4\r`
				: `printf '${reports.map((each) => `\\033]7777;${each}\\007`).join("")}'; sleep 4\r`;
		workspaces.switchTo(second.workspace);
		shell.send(report);
		await until("agent state reaches the terminal", () => shell.status?.agentState?.state === "waiting");
		await sleep(500);
		const state = shell.status?.agentState;
		expect(state?.agent === "claude" && state.state === "waiting", `malformed reports changed the state to ${JSON.stringify(state)}`);
		const row = await until("the terminal's row shows the state", () => {
			const text = rowOf(shell)?.querySelector(".group-row-title")?.textContent ?? "";
			return text.includes("Claude") && text.includes("入力待ち") ? text : null;
		});
		expect(tabOf(workspaces, second.workspace)?.querySelector(".workspace-badge")?.textContent === "待ち 1", `the workspace's tab does not count the terminal waiting: "${tabOf(workspaces, second.workspace)?.textContent}"`);
		await sleep(4500);
		if (!isWindows) await until("state is dropped back at the prompt", () => shell.status?.agentState === null, 12_000);
		return `row "${row}", tab "待ち 1"; malformed reports ignored${isWindows ? "" : "; cleared when the shell returned to its prompt"}`;
	});

	await check("agent-detail", async () => {
		expect(second, "no second workspace");
		// The hook script is POSIX only (see src/bun/agent-hooks.ts).
		if (isWindows) return "skipped on Windows (the agent hook is a shell script)";
		const shell = second.terminal;
		workspaces.switchTo(second.workspace);
		// What the hook prints for Claude Code: the state and the session transcript's path.
		// scripts/smoke.mjs puts the transcripts in a Claude Code folder of the run's own.
		const report = (state: string, file: string) =>
			`printf '\\033]7777;verterm-agent;claude;${state};%s\\007' "$VERTERM_SMOKE_TRANSCRIPTS/${file}"; sleep 3\r`;
		const line = (wanted: string) =>
			until(`the terminal's row shows "${wanted}"`, () => {
				const text = rowOf(shell)?.querySelector(".group-row-detail")?.textContent ?? "";
				return text.includes(wanted) ? text : null;
			});
		const prompt = () => until("back at the prompt", () => (shell.status?.agentState === null ? true : null), 12_000);
		shell.send(report("waiting", "waiting.jsonl"));
		const asking = await line("Bash(npm test) の実行を許可しますか");
		expect(rowOf(shell)?.querySelector(".group-row-detail.asking"), "the permission request is not marked as asking");
		await shot("group-row-asking");
		await prompt();
		shell.send(report("done", "done.jsonl"));
		const said = await line("テストはすべて通りました");
		await prompt();
		// "waiting" with nothing left to allow (Claude Code says so after sitting idle): its words, not a request.
		shell.send(report("waiting", "done.jsonl"));
		await line("テストはすべて通りました");
		expect(!rowOf(shell)?.querySelector(".group-row-detail.asking"), "an idle session is shown as asking");
		await prompt();
		// A .jsonl outside Claude Code's projects folder, directly or through a link inside it, is not read:
		// the state shows, without a line.
		for (const path of ['"$VERTERM_SMOKE_OUTSIDE"', '"$VERTERM_SMOKE_TRANSCRIPTS/link.jsonl"']) {
			shell.send(`printf '\\033]7777;verterm-agent;claude;waiting;%s\\007' ${path}; sleep 4\r`);
			await until("the state arrives", () => (shell.status?.agentState?.state === "waiting" ? true : null));
			await sleep(1500);
			// The row keeps its two lines for it, empty (or with the notice that the agent waits): never the transcript's words.
			const words = rowOf(shell)?.querySelector(".group-row-detail");
			expect(words && !words.matches(".asking") && ["", "Claude が入力を待っています"].includes(words.textContent ?? ""), `a transcript outside the projects folder was read (${path}): "${words?.textContent}"`);
			await prompt();
		}
		return `waiting: "${asking}"; done: "${said}"; idle waiting is not a request; a .jsonl outside the projects folder, and a link to one, are not read`;
	});

	await check("conversation", async () => {
		expect(second, "no second workspace");
		// The reading of transcript lines, on made-up ones.
		const line = (entry: unknown) => JSON.stringify(entry);
		const user = (content: unknown, extra: object = {}) => line({ type: "user", message: { content }, ...extra });
		// Messages taken back stay in the file; the next one names the entry before them as its parent.
		const entry = (uuid: string, parentUuid: string | null, content: unknown, type = "user") => line({ type, uuid, parentUuid, message: { content } });
		const said = (text: string) => [{ type: "text", text }];
		const history = [
			entry("a", null, "stopped first"),
			entry("b", null, "first"),
			entry("c", "b", [{ type: "tool_use", id: "x", name: "Read", input: {} }], "assistant"),
			entry("d", "c", [{ type: "tool_use", id: "y", name: "Read", input: {} }], "assistant"),
			entry("e", "c", [{ type: "tool_result", tool_use_id: "x", content: "ok" }]), // both results: the parent is the call, nothing was taken back
			entry("f", "d", [{ type: "tool_result", tool_use_id: "y", content: "ok" }]),
			entry("g", "f", said("answer"), "assistant"),
			entry("h", "g", "taken back"),
			entry("i", "h", said("its answer"), "assistant"),
			entry("j", "g", "<bash-input>ls</bash-input>"),
			entry("k", "j", "last"),
		];
		const places = history.map((_, index) => index * 100);
		const shape = (read: ReturnType<typeof readEntries>) => read.items.map((item) => (item.kind === "rewound" ? `rewound ${item.from}` : "text" in item && item.kind !== "result" ? item.text : item.kind)).join("|");
		expect(shape(readEntries(history, places)) === "first|tool|tool|result|result|answer|shell|last", `a rewound conversation reads ${shape(readEntries(history, places))}`);
		const added = readEntries(history.slice(9), places.slice(9));
		expect(added.unknown.join() === "g" && shape(added) === "shell|last", `lines added after a rewind read ${shape(added)}, without ${added.unknown}`);
		expect(shape(readEntries(history.slice(6), places.slice(6), 3)) === "rewound 700|shell|last", `lines added after a rewind, with those before, read ${shape(readEntries(history.slice(6), places.slice(6), 3))}`);
		expect(shape(readEntries(history.slice(1, 2), [100])) === "rewound 0|first", "the first message written anew does not take the one before with it");
		const items = parseConversation([
			user("こんにちは<system-reminder>x</system-reminder>"),
			user([{ type: "text", text: "<command-name>/clear</command-name> <command-message>clear</command-message> <command-args></command-args>" }]),
			user("meta", { isMeta: true }),
			user("subagent", { isSidechain: true }),
			"{broken",
			"null",
			line({ type: "assistant", message: { content: [{ type: "thinking", thinking: "x" }, { type: "text", text: "はい" }, { type: "tool_use", id: "w", name: "Write", input: { file_path: "/a/b.md", content: "one\ntwo\n" } }] } }),
			user([{ type: "tool_result", tool_use_id: "w", content: [{ type: "text", text: "y".repeat(30_000) }], is_error: true }]),
			line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "e", content: "ok" }] }, toolUseResult: { structuredPatch: [{ oldStart: 3, newStart: 3, lines: ["-a", "+b"] }] } }),
			line({ type: "system", content: "noise" }),
			user("<bash-input>git pull</bash-input>"),
			user("<bash-stdout>\x1b[32mUpdated\x1b[0m &lt;b&gt; &amp;lt;\n</bash-stdout><bash-stderr>warned</bash-stderr>"),
			user("<bash-stdout><persisted-output>\nOutput too large\n\nPreview:\n<\\b\\> &lt;\n...\nThe backslash after each opening angle bracket and before each closing one in this preview was added by Claude Code; it is not in the output.\n</persisted-output></bash-stdout><bash-stderr></bash-stderr>"),
			user("<bash-stdout></bash-stdout><bash-stderr></bash-stderr>"),
			user("<bash-input>ls</bash-input><bash-stdout>a.txt</bash-stdout><bash-stderr></bash-stderr>"),
			user([{ type: "text", text: "[Image #1] これ" }, { type: "image" }]),
			user([{ type: "image" }]),
			line({ type: "attachment", attachment: { type: "queued_command", commandMode: "prompt", origin: { kind: "human" }, prompt: "途中で" } }),
			line({ type: "attachment", attachment: { type: "queued_command", commandMode: "prompt", origin: { kind: "peer" }, isMeta: true, prompt: "agent" } }),
			line({ type: "attachment", attachment: { type: "queued_command", commandMode: "task-notification", prompt: "task" } }),
		]);
		const kinds = items.map((item) => item.kind).join(" ");
		expect(kinds === "user user assistant tool result result shell output output output shell output user user user", `parsed as ${kinds}`);
		const [hello, command, , write, failed, patched] = items;
		expect(hello?.kind === "user" && hello.text === "こんにちは" && command?.kind === "user" && command.text === "/clear", `the person's words: ${JSON.stringify([hello, command])}`);
		expect(write?.kind === "tool" && write.summary === "b.md" && write.edit?.hunks[0]?.lines.join() === "+one,+two", `a Write: ${JSON.stringify(write)}`);
		expect(failed?.kind === "result" && !failed.ok && failed.text.length < 21_000, "a long failed result was not marked and cut");
		expect(patched?.kind === "result" && patched.hunks?.[0]?.oldStart === 3, `structuredPatch: ${JSON.stringify(patched)}`);
		const texts = items.slice(6).map((item) => ("text" in item ? item.text : "command" in item ? item.command : ""));
		expect(texts.join("|") === "git pull|Updated <b> &lt;\nwarned|Output too large\n\nPreview:\n<b> &lt;\n...|（出力なし）|ls|a.txt|これ||途中で", `"!" commands and images: ${JSON.stringify(texts)}`);
		// The hook script is POSIX only (see src/bun/agent-hooks.ts).
		if (isWindows) return "parser only on Windows (the agent hook is a shell script)";

		const { workspace } = second;
		workspaces.switchTo(workspace);
		const before = workspace.layout.activeView;
		workspace.layout.newTerminal();
		const shell = workspace.layout.activeView as TerminalTab;
		const q = <T extends HTMLElement = HTMLElement>(selector: string) => shell.el.querySelector<T>(selector);
		try {
			await withTimeout(shell.whenReady, 30_000, "pty ready");
			const report = (state: string, path: string) => `printf '\\033]7777;verterm-agent;claude;${state};%s\\007' "${path}"`;
			// Outside the projects folder, directly and through a link: nothing to show.
			for (const path of ["$VERTERM_SMOKE_OUTSIDE", "$VERTERM_SMOKE_TRANSCRIPTS/link.jsonl"]) {
				shell.send(`${report("done", path)}; sleep 4\r`);
				await until("the state arrives", () => (shell.status?.agentState?.state === "done" ? true : null));
				await sleep(1500);
				const page = await api.conversation(shell.scrollbackId, 0, null);
				expect(q(".conversation-switch")?.hidden && !shell.status?.conversation && page.session === null && page.items.length === 0, `a transcript outside the projects folder was offered (${path})`);
				await until("back at the prompt", () => shell.status?.agentState === null, 12_000);
			}
			// Claude Code runs (a link of that name to `sleep`), but no hook told of a conversation: the switch is
			// there, and choosing the conversation says what is missing (a smoke run's hooks are not registered).
			shell.send(`ln -sf "$(command -v sleep)" "$VERTERM_SMOKE_TRANSCRIPTS/claude"; "$VERTERM_SMOKE_TRANSCRIPTS/claude" 40\r`);
			await until("the switch appears without a conversation", () => shell.status?.agent === "claude" && q(".conversation-switch")?.hidden === false, 15_000);
			q<HTMLButtonElement>('.conversation-switch [data-value="talk"]')!.click();
			await until("the reason is told", () => [...document.querySelectorAll(".toast")].some((el) => el.textContent?.includes("Claude Code の状態を登録してください")));
			expect(q(".conversation")?.hidden, "an unknown conversation was shown");
			shell.send("\x03");
			await until("the switch goes with Claude Code", () => q(".conversation-switch")?.hidden === true, 15_000);
			// A session opened or resumed ("start", nothing sent yet) already offers its conversation, and says nothing of the agent's state.
			shell.send(`${report("start", "$VERTERM_SMOKE_TRANSCRIPTS/conversation.jsonl")}; sleep 5\r`);
			await until("the switch appears for a session just resumed", () => q(".conversation-switch")?.hidden === false && shell.status?.conversation);
			expect(shell.status?.agentState === null, `opening a session set the state ${JSON.stringify(shell.status?.agentState)}`);
			await until("the switch goes with the session", () => q(".conversation-switch")?.hidden === true, 15_000);
			// `cat` stands in for the agent: what the composer sends is added to the transcript.
			shell.send(`cp "$VERTERM_SMOKE_TRANSCRIPTS/conversation.jsonl" "$VERTERM_SMOKE_TRANSCRIPTS/live.jsonl"; ${report("done", "$VERTERM_SMOKE_TRANSCRIPTS/live.jsonl")}; cat >> "$VERTERM_SMOKE_TRANSCRIPTS/live.jsonl"\r`);
			await until("the switch appears", () => q(".conversation-switch")?.hidden === false);
			expect(q(".conversation")?.hidden, "the conversation is shown without being chosen");
			shell.toggleConversation?.();
			const prose = await until("the reply is drawn", () => q(".conversation-assistant h2"));
			expect(prose.textContent === "調べます" && q(".conversation-bubble")?.textContent === "テストを流して", "the prompt and the reply are not shown");
			expect(!q(".conversation-assistant img") && q(".conversation-assistant a")?.textContent === "画像: 図", "a remote image was not turned into a link");
			const group = q<HTMLDetailsElement>(".conversation-tools");
			expect(group && !group.open && group.querySelector("summary")?.textContent === "2件の操作", `the two calls are not folded: ${group?.textContent}`);
			group.open = true;
			const bash = q<HTMLDetailsElement>(".conversation-tool")!;
			bash.open = true;
			await until("the output shows", () => bash.querySelector(".conversation-io.output")?.textContent === "conversation-smoke-output");
			group.open = false;
			bash.open = false;
			const edit = q(".conversation-edit");
			expect(edit?.querySelector(".conversation-added")?.textContent === "+1" && edit.querySelector(".diff-row.add .diff-num:nth-child(2)")?.textContent === "7" && edit.querySelector(".diff-row.del .hljs-keyword"), `the edit is not a highlighted diff: ${edit?.innerHTML.slice(0, 300)}`);
			expect(q(".conversation-shell-command")?.textContent === "git pull" && q(".conversation-shell > .conversation-io.output")?.textContent === "bang-smoke-output", "a ! command is not shown with its output");
			const sentImage = await until("the image sent is drawn", () => q<HTMLImageElement>(".conversation-list .conversation-picture img"));
			await until("the image is read from the transcript", () => sentImage.naturalWidth > 0);
			sentImage.closest("button")!.click();
			const large = await until("the image opens over the app", () => document.querySelector<HTMLImageElement>(".image-backdrop img"));
			await until("the large image is drawn", () => large.naturalWidth > 0);
			await shot("conversation-image-open");
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
			expect(!document.querySelector(".image-backdrop"), "Escape did not close the image");
			q(".conversation-input")!.focus();
			await shot("conversation");
			const composer = q<HTMLTextAreaElement>(".conversation-input")!;
			expect(document.activeElement === composer, "the keyboard is not in the composer");
			// Not into the shell's prompt: until a command is seen in front, nothing is sent.
			await until("the program is noticed", () => shell.status?.process);
			composer.value = line({ type: "assistant", message: { content: [{ type: "text", text: "composer-smoke" }] } });
			// The Enter of an IME conversion sends nothing.
			composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true }));
			expect(composer.value !== "", "the Enter that confirms a conversion sent the message");
			composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
			await until("the sent text reaches the shell and is read back", () => [...shell.el.querySelectorAll(".conversation-assistant")].some((each) => each.textContent?.trim() === "composer-smoke"));
			// (The echo may wrap in the middle of the word in a narrow pane.)
			expect(composer.value === "" && shell.screenText().replaceAll("\n", "").includes("composer-smoke"), "the composer's text did not go to the terminal");
			// A message taken back goes once the next one stands in its place, also when the two are read apart.
			const bubbles = () => [...shell.el.querySelectorAll(".conversation-list .conversation-bubble")].map((each) => each.textContent);
			shell.send(`${entry("r1", null, said("before"), "assistant")}\r${entry("r2", "r1", "taken-back")}\r`);
			await until("the message is read", () => bubbles().at(-1) === "taken-back");
			shell.send(`${entry("r3", "r1", "in-its-place")}\r`);
			await until("the message in its place is read", () => bubbles().at(-1) === "in-its-place");
			expect(!bubbles().includes("taken-back") && bubbles()[0] === "テストを流して", `after a rewind the messages are ${JSON.stringify(bubbles())}`);
			// Text for the agent goes into the box while the conversation covers the terminal, which is out of Tab's reach.
			const composed = shell.compose("メモ");
			expect(composed && q<HTMLTextAreaElement>(".conversation-input")!.value === "メモ" && q(".terminal-host")?.inert, "text meant for the agent did not go into the composer");
			composer.value = "";
			// A "!" command gets into the transcript only when it is done: until then it stays shown, and can be stopped.
			composer.value = "!long-command";
			composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
			await until("the command shows as running", () => q(".conversation-pending")?.textContent?.includes("!long-command") && q(".conversation-stop")?.hidden === false);
			await sleep(6000);
			expect(q(".conversation-pending")?.textContent?.includes("!long-command") && q(".conversation-stop")?.hidden === false, "a command that takes long is not shown any more");
			shell.send("\x04");
			await until("the switch goes with the agent", () => q(".conversation-switch")?.hidden === true && q(".conversation")?.hidden, 12_000);
			// Images: a stand-in names one when its path is pasted, as Claude Code does, and tells what came by each Enter.
			shell.send(`${report("done", "$VERTERM_SMOKE_TRANSCRIPTS/live.jsonl")}; stty -icanon -echo; perl -e '$|=1; while (sysread(STDIN, $b, 4096)) { $all .= $b; print "[Image #", ++$n, "]" if $b =~ /image-\\d+\\.png/; if ($b =~ /[\\r\\n]/) { print "GOT:", ($all =~ /^see this.*image-\\d+\\.png\\s*$/s ? "both" : "other"), "\\n"; $all = "" } }'\r`);
			await until("the switch appears again", () => q(".conversation-switch")?.hidden === false && shell.status?.process);
			shell.toggleConversation?.();
			await until("the conversation is shown again", () => !q(".conversation")?.hidden);
			const canvas = h("canvas", { width: "80", height: "60" });
			canvas.getContext("2d")!.fillRect(10, 10, 40, 30);
			const picture = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
			const pasteImage = (type: string) => {
				const clipboardData = new DataTransfer();
				clipboardData.items.add(new File([picture!], "image.png", { type }));
				composer.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
			};
			pasteImage("image/png");
			pasteImage("image/png");
			expect(shell.el.querySelectorAll(".conversation-image img").length === 2, "the pasted images are not shown");
			await shot("conversation-images");
			q<HTMLButtonElement>(".conversation-image .icon-btn")!.click();
			expect(shell.el.querySelectorAll(".conversation-image").length === 1, "an image could not be taken out");
			composer.value = "!ls";
			composer.dispatchEvent(new Event("input", { bubbles: true }));
			expect(q(".conversation-composer.shell") && q(".conversation-shell-badge")?.hidden === false, "a ! command is not marked in the box");
			await shot("conversation-shell-input");
			q<HTMLButtonElement>(".conversation-send")!.click();
			expect(composer.value === "!ls" && q(".conversation-image"), "a ! command was sent with an image");
			composer.value = "see this";
			q<HTMLButtonElement>(".conversation-send")!.click();
			await until("the message shows at once", () => q(".conversation-pending .conversation-bubble")?.textContent === "see this" && q(".conversation-pending .conversation-picture img"));
			await until("the words and the image arrive before the Enter", () => shell.screenText().includes("GOT:both"));
			expect(composer.value === "" && q(".conversation-images")?.hidden && q(".conversation-shell-badge")?.hidden, "the box still holds what was sent");
			shell.send("\x03");
			await until("the switch goes with the stand-in", () => q(".conversation-switch")?.hidden === true, 12_000);
			shell.send("stty sane\r");
			// A permission request: a card, and nothing is typed for the person.
			// With the setting on it comes by itself, and leaves the keyboard where the person has it.
			const elsewhere = document.getElementById("btn-settings")!;
			elsewhere.focus();
			boot.config.conversation.auto = true;
			shell.send(`${report("waiting", "$VERTERM_SMOKE_TRANSCRIPTS/waiting.jsonl")}; sleep 8\r`);
			await until("the conversation comes by itself", () => q(".conversation-switch")?.hidden === false && !q(".conversation")?.hidden);
			expect(document.activeElement === elsewhere, "the conversation took the keyboard as it came");
			boot.config.conversation.auto = false;
			await until("the request is read", () => shell.status?.agentState?.asking);
			const ask = await until("the card shows", () => (q(".conversation-ask")?.hidden === false ? q(".conversation-ask") : null));
			expect(ask.textContent?.includes("Bash(npm test)"), `the card says "${ask.textContent}"`);
			composer.value = "yes";
			q<HTMLButtonElement>(".conversation-send")!.click();
			expect(composer.value === "yes", "a message was sent into a permission request");
			composer.value = "";
			ask.querySelector("button")!.click();
			expect(q(".conversation")?.hidden, "the card's button did not show the terminal");
			shell.send("\x03");
			return "transcript lines parsed; outside the projects folder nothing is offered; prose, folded calls and a highlighted diff shown; the composer's text reached the shell and the file was read on; a permission request shows a card and takes no message";
		} finally {
			boot.config.conversation.auto = false;
			shell.send("\x03");
			workspace.layout.closeView(shell);
			if (before) workspace.layout.revealView(before);
		}
	});

	await check("agent-question", async () => {
		// The box and the question, as Claude Code 2.1.358 draws them.
		const rule = "─".repeat(40);
		for (const [lines, want] of [
			[["❯ 前の依頼", "● 返答", rule, "❯ 1. 番号で始まる書きかけ", rule, "  ? for shortcuts"], "box"],
			[["❯ 前の依頼", rule, "Do you want to proceed?", "❯ 1. Yes", "  2. No"], "question"],
			[["❯ 1. 前の依頼", "出力の途中"], null],
			[["❯ 1. 前の依頼", "  2. もう1つ", "Showing detailed transcript · ctrl+o to toggle"], null],
			[["Do you want to proceed?", "  1. Yes", "  2. No", "Send or clear your message to answer", rule, "❯ 書きかけ", rule], "question"],
			[["● 返答", rule, "! ls", rule, "  ! for shell mode"], "box"],
			[["● 返答", "─── ↑ 29 more ─────────", "  長い文の続き", rule], "box"],
			[["$ ls", "a.txt"], null],
		] as const) {
			const got = readAgentScreen([...lines]);
			expect(got === want, `${JSON.stringify(lines)} read as ${got}`);
		}
		const held = boxText(["● 返答", rule, "❯ 1行目", "  ❯ 貼った行", rule, "  ? for shortcuts"]);
		expect(held === "1行目\n  ❯ 貼った行", `the box holds ${JSON.stringify(held)}`);
		const command = boxText([rule, "! npm test", rule, "  ! for shell mode"]);
		expect(command === "!npm test", `the box with a shell command holds ${JSON.stringify(command)}`);
		// Claude Code wraps a longer paste in tags of its own; a file with a line is a link.
		const [pasted] = parseConversation([JSON.stringify({ type: "user", message: { content: '<pasted_content id="d1e6">\n貼った行\n</pasted_content id="d1e6">' } })]);
		expect(pasted?.kind === "user" && pasted.text === "貼った行", `a paste reads ${JSON.stringify(pasted)}`);
		const link = renderMarkdown("[a](note.md:12) [b](javascript:1)").article.querySelectorAll("a");
		expect(link[0]?.getAttribute("href") === "./note.md:12" && ![...link].some((each) => each.getAttribute("href")?.includes("javascript")), "a file with a line is not a link, or a script is one");
		if (isWindows) return "the reading only on Windows (the agent hook is a shell script)";
		workspaces.switchTo(first);
		const before = layout.activeView;
		layout.newTerminal();
		const shell = layout.activeView as TerminalTab;
		const q = <T extends HTMLElement = HTMLElement>(selector: string) => shell.el.querySelector<T>(selector);
		try {
			await withTimeout(shell.whenReady, 30_000, "pty ready");
			// Only "running" is reported: that it asks, and that it was answered, is on its screen alone.
			shell.send(
				`printf '\\033]7777;verterm-agent;claude;running;%s\\007' "$VERTERM_SMOKE_TRANSCRIPTS/conversation.jsonl"; sh -c 'printf "\\033[2J\\033[HDo you want to proceed?\\n❯ 1. Yes\\n  2. No\\n"; read answer; printf "\\033[2J\\033[H${rule}\\n❯ \\n${rule}\\n"; read stopped; printf "\\033[2J\\033[H${rule}\\n! npm test\\n${rule}\\n"; sleep 20'\r`,
			);
			await until("the question is noticed", () => shell.status?.agentState?.state === "waiting", 10_000);
			await until("the conversation is known", () => shell.status?.conversation && shell.status.process);
			shell.toggleConversation?.();
			const ask = await until("the card shows", () => (q(".conversation")?.hidden === false && q(".conversation-ask")?.hidden === false ? q(".conversation-ask") : null));
			ask.querySelector("button")!.click();
			expect(q(".conversation")?.hidden, "the card's button did not show the terminal");
			shell.send("\r");
			await until("the conversation comes back once answered", () => shell.status?.agentState?.state === "running" && q(".conversation")?.hidden === false, 10_000);
			// A command stopped in the terminal is back in its box: a message pasted there would be made part of it, and run.
			shell.send("\r");
			await until("the command is in the box", () => shell.screenText().includes("! npm test"));
			const composer = q<HTMLTextAreaElement>(".conversation-input")!;
			composer.value = "after-the-command";
			q<HTMLButtonElement>(".conversation-send")!.click();
			await until("the terminal is shown instead", () => q(".conversation")?.hidden && composer.value === "after-the-command");
			expect(!shell.screenText().includes("after-the-command"), "the message was typed after the command");
			return "a question on Claude Code's screen shows as waiting before any report; answered, it is running again and the conversation comes back; a message is not added to a command left in the box";
		} finally {
			shell.send("\x03");
			layout.closeView(shell);
			if (before) layout.revealView(before);
		}
	});

	await check("codex-state", async () => {
		expect(second, "no second workspace");
		// The hook script is POSIX only, and nothing is registered on Windows (see src/bun/agent-hooks.ts).
		if (isWindows) return "skipped on Windows (the agent hook is a shell script)";
		const { workspace } = second;
		// Registration, into the made-up $CODEX_HOME of scripts/smoke.mjs (twice: the second changes nothing).
		const result = await api.smokeCodexHooks();
		expect(result.written[0]?.length === 2 && result.written[1]?.length === 0, `registration wrote ${JSON.stringify(result.written)}`);
		expect(result.registered, "registered hooks are not recognised as registered");
		for (const kept of ["# my Codex settings (keep this comment)", 'model = "gpt-5.5"', "notifications = true # inline comment", '[hooks.state."/somewhere/hooks.json:stop:0:0"]', 'trusted_hash = "sha256:0123"', '[profiles.fast]\nmodel = "gpt-5.5-mini"']) {
			expect(result.config.includes(kept), `config.toml lost ${JSON.stringify(kept)}:\n${result.config}`);
		}
		const argv = result.notify as string[];
		expect(
			Array.isArray(argv) && argv.length === 5 && argv[0]!.endsWith("/agent-hook.sh") && argv[1] === "codex" && argv[2] === "notify" && argv[3]!.endsWith("/prev-notify.sh") && argv[4] === "--from-codex",
			`notify is ${JSON.stringify(argv)}`,
		);
		const events = result.hooks.hooks ?? {};
		for (const event of ["UserPromptSubmit", "PostToolUse", "PermissionRequest", "Stop", "SessionEnd"]) {
			expect(events[event]?.some((entry) => entry.hooks?.some((hook) => /agent-hook\.sh'? codex \w+$/.test(hook.command ?? ""))), `hooks.json has no hook for ${event}`);
		}
		expect(events.Stop?.[0]?.hooks?.[0]?.command === "echo user-hook", "the user's own Stop hook was not kept first");
		expect(!JSON.stringify(events).includes("/old/place/"), "a copy of the hook left elsewhere was not replaced");
		// The same for Claude Code's settings (in memory): copies left elsewhere count as not registered, and are replaced.
		const stale = await api.smokeStaleRegistrations();
		const staleHooks = JSON.stringify(stale.hooks);
		expect(!stale.hooksBefore && stale.hooksAfter && !staleHooks.includes("/.old/") && staleHooks.includes("echo user-hook"), `Claude Code hooks over stale copies: ${staleHooks}`);
		expect(!stale.reportsBefore && !stale.earlierRegistered && stale.earlierReports, "hooks registered by an earlier version must ask to be registered again, and still count as reporting");
		// Every way a turn of Claude Code goes on or ends is reported: left out, the row kept the state before it (running, waiting).
		for (const [event, state] of [["SessionStart", "start"], ["UserPromptSubmit", "running"], ["PostToolUse", "running"], ["PostToolBatch", "running"], ["Notification", "waiting"], ["Stop", "done"], ["Interrupt", "done"], ["StopFailure", "done"], ["SessionEnd", "exit"]] as const) {
			expect(stale.hooks.hooks[event]?.some((entry) => entry.hooks?.some((hook) => hook.command === `~/.verterm/agent-hook.sh claude ${state}`)), `Claude Code's ${event} is not registered as ${state}: ${staleHooks}`);
		}
		expect(
			!stale.statusBefore && stale.statusAfter && stale.statusLine.statusLine.command === "~/.verterm/claude-statusline.sh ~/.claude/my-line.sh",
			`status line over a stale copy: ${JSON.stringify(stale.statusLine)}`,
		);
		const shellLine = stale.shellLine.statusLine.command;
		expect(shellLine === String.raw`~/.verterm/claude-statusline.sh sh -c 'input=$(cat); echo "$input" | jq -r '\''.model.id'\'' -'`, `a status line in shell syntax is not handed to a shell whole: ${shellLine}`);
		// Codex just installed: no folder, no config.toml, no hooks.json yet.
		const fresh = await api.smokeCodexHooks(true);
		expect(fresh.written[0]?.length === 2 && fresh.written[1]?.length === 0 && fresh.registered, `registration into an empty Codex folder wrote ${JSON.stringify(fresh.written)} (registered: ${fresh.registered})`);
		const freshNotify = fresh.notify as string[];
		expect(Array.isArray(freshNotify) && freshNotify.length === 3 && freshNotify[2] === "notify", `notify in a new config.toml is ${JSON.stringify(freshNotify)}`);

		// Two panes in the background workspace: only the one Codex reports from changes.
		workspaces.switchTo(workspace);
		workspace.layout.split("row");
		const paneA = second.terminal;
		const paneB = await until("a second terminal", () => workspaces.terminals(workspace).find((view) => view !== paneA));
		let row = "";
		let setsidChecked = "a hook without a terminal (setsid) -> only pane B";
		let petChecked = "";
		try {
			await withTimeout(paneB.whenReady, 30_000, "second pane ready");
			workspaces.switchTo(first);
			await sleep(300);
			const quote = (arg: string) => `'${arg.replaceAll("'", `'\\''`)}'`;
			const tail = (pane: TerminalTab) => JSON.stringify(pane.output().slice(-300));
			// What Codex runs after a turn: the notify command, with its JSON appended (in the terminal Codex runs in).
			const thread = "0193b0c4-5e6f-7a8b-9c0d-1e2f3a4b5c6d"; // Codex's thread ids are UUIDs (shorter ones are not taken as a conversation)
			const payload = JSON.stringify({ type: "agent-turn-complete", "thread-id": thread, "turn-id": "1", cwd: "/", "input-messages": ["テストして"], "last-assistant-message": "完了しました" });
			// Two turns, 4 s apart (with notify alone nothing comes between them): each is a notice.
			const notify = [...argv, payload].map(quote).join(" ");
			const noticesFrom = (pane: TerminalTab) => workspaces.notifications.notices.filter((each) => each.view === pane).length;
			const earlier = noticesFrom(paneA); // the Claude Code checks above report from this terminal too
			// The desktop pet (claude-pets) gets no file for Claude Code's reports above (the pet hears Claude Code itself).
			const petEntries = async () => Object.entries((await api.smokePets()).files);
			const petFiles = async () => (await petEntries()).map(([, file]) => file);
			expect((await petFiles()).length === 0, `Claude Code's reports reached the pet: ${JSON.stringify(await petFiles())}`);
			paneA.send(`${notify}; sleep 4; ${notify}; sleep 10\r`);
			await until("pane A reports done", () => paneA.status?.agentState?.agent === "codex" && paneA.status.agentState.state === "done");
			await sleep(500);
			expect(paneB.status?.agentState === null, `pane B took pane A's report: ${JSON.stringify(paneB.status?.agentState)}`);
			// ...but Codex's state, as a file of the pane's own.
			const [petNameA, petA] = await until("pane A's state reaches the pet", async () => (await petEntries()).find(([, file]) => file.event === "verterm:codex:done"));
			expect(petA.session_id === thread && petA.state === "done" && petA.then === "idle", `pet file for pane A: ${JSON.stringify(petA)}`);
			const petNames = [petNameA];
			await until("the user's own notify command ran", () => paneA.output().includes('PREV-NOTIFY[--from-codex {"type":"agent-turn-complete"'));
			const attention = workspace.layout.attentionViews();
			expect(attention.includes(paneA) && !attention.includes(paneB), "the reporting pane is not the only one marked");
			const notice = workspaces.notifications.latestUnread(workspace);
			expect(notice?.view === paneA && notice.body === "Codex の応答が終わりました", `notice: ${JSON.stringify(notice && { body: notice.body, fromA: notice.view === paneA })}`);
			// The workspace is behind another: its tab says there is something unread, and what, in its tooltip.
			row = await until("the workspace's tab shows the unread notice", () => {
				const tab = tabOf(workspaces, workspace);
				return tab && !tab.classList.contains("active") && tab.dataset.state === "unread" && tab.title.includes("Codex の応答が終わりました") ? `tab ${tab.dataset.state}` : null;
			});
			await until("the second turn is a notice too", () => noticesFrom(paneA) === earlier + 2, 10_000).catch((error: Error) => {
				throw new Error(`${error.message} (${noticesFrom(paneA) - earlier} notices, state ${JSON.stringify(paneA.status?.agentState)}, pane A: ${tail(paneA)})`);
			});
			expect(noticesFrom(paneB) === 0, "pane B has a notice of pane A's");
			// What a Codex hook runs: in a session of its own, without a terminal (Codex
			// starts hooks with setsid), with the hook's JSON on stdin. It must still reach pane B.
			const setsid =
				"import os,subprocess,sys; pid=os.fork(); " +
				'(os.setsid(), os._exit(subprocess.run(sys.argv[1:], input=b"{}").returncode)) if pid==0 else os.waitpid(pid,0)';
			// python3 stands in for setsid (not on macOS); without it this part is skipped.
			paneB.send(`if command -v python3 >/dev/null; then python3 -c ${quote(setsid)} ${quote(argv[0]!)} codex waiting; echo hook-''ran; sleep 8; else echo no-''python3; fi\r`);
			const python = await until("the hook ran or python3 is missing", () => (tail(paneB).includes("hook-ran") ? "yes" : tail(paneB).includes("no-python3") ? "no" : null));
			if (python === "no") setsidChecked = "a hook without a terminal not checked (no python3)";
			else {
				try {
					await until("pane B reports waiting", () => paneB.status?.agentState?.agent === "codex" && paneB.status.agentState.state === "waiting");
				} catch (error) {
					throw new Error(`${(error as Error).message}; pane B: ${tail(paneB)}`);
				}
			}
			expect(paneA.status?.agentState?.state === "done", `pane A changed to ${JSON.stringify(paneA.status?.agentState)}`);
			if (python === "yes") {
				const [petNameB] = await until("pane B's wait reaches the pet as perm", async () => (await petEntries()).find(([, file]) => file.event === "verterm:codex:waiting" && file.state === "perm"));
				expect(petNameB !== petNameA, "panes A and B share one pet file");
				petNames.push(petNameB);
			}
			// In front, the two panes are one group with one row: it leads with the most pressing of their states
			// (pane B waiting, over pane A done), and the workspace's tab counts the one waiting. The shot shows them.
			workspaces.notifications.forget((each) => each.owner === workspace);
			workspaces.switchTo(workspace);
			await until("the group's row leads with the most pressing state", () => {
				const title = rowOf(paneA)?.querySelector(".group-row-title")?.textContent ?? "";
				if (rowOf(paneA) !== rowOf(paneB)) return false;
				if (python === "no") return title.includes("Codex · 完了");
				return title.includes("Codex · 入力待ち") && tabOf(workspaces, workspace)?.querySelector(".workspace-badge")?.textContent === "待ち 1";
			});
			await shot("sidebar-codex");
			workspaces.switchTo(first);
			await until("both panes are cleared back at the prompt", () => paneA.status?.agentState === null && paneB.status?.agentState === null, 15_000);
			await until("the pet's files end with the agents", async () => {
				const files = (await api.smokePets()).files;
				return petNames.every((name) => files[name]?.state === "end" && files[name].then === null && files[name].session_id === (name === petNameA ? thread : files[name].session_id));
			});
			petChecked = `the pet got no file for Claude Code, done${python === "yes" ? " and perm, each pane in its own file," : " (perm and a second pane not checked: no python3)"} then end`;
		} finally {
			// Apart: bash throws away what was typed in one go with Ctrl+C (zsh does not), and the pane would stay.
			paneB.send("\x03");
			await sleep(300);
			paneB.send("exit\r");
			await until("the extra pane closes", () => workspaces.terminals(workspace).length === 1, 8000);
		}
		return `registration kept config.toml's comments, tables and own notify (now called through the script), and hooks.json's own hook; copies of the scripts left elsewhere replaced (Codex hooks, Claude Code hooks and status line); notify report -> only pane A ("${row}", notice, attention), a second turn notifies again, the user's notify still ran; ${setsidChecked}; ${petChecked}`;
	});

	await check("opencode-state", async () => {
		expect(second, "no second workspace");
		// The plugin runs the hook script, which is POSIX only (see src/bun/agent-hooks.ts).
		if (isWindows) return "skipped on Windows (the agent hook is a shell script)";
		const { workspace, terminal: shell } = second;
		const result = await api.smokeOpencodePlugin();
		expect(result.registered, "the plugin written is not recognised as registered");
		workspaces.notifications.forget(() => true);
		workspaces.switchTo(first);
		const quote = (arg: string) => `'${arg.replaceAll("'", `'\\''`)}'`;
		const tail = () => JSON.stringify(shell.output().slice(-300));
		// What OpenCode does with the plugin, in the terminal OpenCode would run in (the plugin's
		// server is a child of OpenCode's screen with --standalone): a turn with a permission
		// asked, and a subagent that finishes first.
		shell.send(`HOME=${quote(result.home)} ${quote(result.bun)} ${quote(result.runner)} ${quote(result.file)}\r`);
		const state = (wanted: string) =>
			until(`OpenCode reports ${wanted}`, () => (shell.status?.agentState?.agent === "opencode" && shell.status.agentState.state === wanted ? true : null), 15_000).catch((error: Error) => {
				throw new Error(`${error.message} (state ${JSON.stringify(shell.status?.agentState)}, terminal: ${tail()})`);
			});
		await state("running");
		await state("waiting");
		// The workspace is behind another: its tab counts the terminal waiting.
		const row = await until("the workspace's tab shows that OpenCode waits", () => {
			const tab = tabOf(workspaces, workspace);
			return tab && !tab.classList.contains("active") && tab.dataset.state === "waiting" ? (tab.querySelector(".workspace-badge")?.textContent ?? null) : null;
		});
		const notice = await until("a notice that OpenCode waits", () => workspaces.notifications.latestUnread(workspace));
		expect(notice.body === "OpenCode が入力を待っています", `notice: ${notice.body}`);
		await state("running");
		await state("done");
		// The subagent's session ended at step 5, the turn at step 6: "done" only after the turn.
		expect(shell.output().includes("STEP 6"), `"done" came before the turn ended: ${tail()}`);
		await until("the runner finished", () => (shell.output().includes("CLEANED") ? true : null), 20_000);
		expect(shell.output().includes("SUBSCRIBED true"), `the plugin did not ask for every event it handles: ${tail()}`);
		await until("cleared back at the prompt", () => (shell.status?.agentState === null ? true : null), 15_000);
		// Without a terminal, as in OpenCode's shared background server: the plugin's reports must not
		// reach the pane an ancestor of it runs in. python3 stands in for setsid (not on macOS).
		const detached = await api.smokeOpencodePlugin();
		const setsid = "import os,subprocess,sys; pid=os.fork(); (os.setsid(), os._exit(subprocess.run(sys.argv[1:]).returncode)) if pid==0 else os.waitpid(pid,0)";
		// Watched while it runs: any OpenCode state on the pane is a report that got through.
		const seen: string[] = [];
		const watch = setInterval(() => {
			const reported = shell.status?.agentState;
			if (reported?.agent === "opencode") seen.push(reported.state);
		}, 50);
		shell.send(
			`echo detached-''start; if command -v python3 >/dev/null; then HOME=${quote(detached.home)} python3 -c ${quote(setsid)} ${quote(detached.bun)} ${quote(detached.runner)} ${quote(detached.file)} short; echo detached-''ran; else echo no-''python3; fi\r`,
		);
		const python = await until("the detached run ended or python3 is missing", () => (tail().includes("detached-ran") ? "yes" : tail().includes("no-python3") ? "no" : null), 20_000).finally(() =>
			clearInterval(watch),
		);
		let detachedChecked = "a run without a terminal not checked (no python3)";
		if (python === "yes") {
			// This run's output only (the first run printed the same words): from the marker echoed before it.
			const out = shell.output();
			const run = out.slice(out.lastIndexOf("detached-start"));
			expect(
				run.startsWith("detached-start") && run.includes("SUBSCRIBED true") && run.includes("CLEANED") && run.lastIndexOf("detached-ran") > run.lastIndexOf("CLEANED"),
				`the run without a terminal did not finish: ${tail()}`,
			);
			expect(seen.length === 0, `a plugin without a terminal reported to the pane: ${JSON.stringify([...new Set(seen)])}`);
			detachedChecked = "nothing reported without a terminal";
		}
		workspaces.notifications.forget(() => true);
		return `plugin registered, asks for all 8 events it handles; running -> waiting ("${row}", notice) -> running -> done after the subagent and the turn ended; ${detachedChecked}`;
	});

	await check("notifications", async () => {
		expect(second, "no second workspace");
		const { workspace, terminal: shell } = second;
		// The agent checks above leave notices of their own: start from none.
		workspaces.notifications.forget(() => true);
		workspaces.switchTo(first); // the notifying terminal is now in the background
		await sleep(300);
		shell.send(
			isWindows
				? 'Write-Host -NoNewline "$([char]27)]9;smoke-notice$([char]7)"\r'
				: "printf '\\033]9;smoke-notice\\007'\r",
		);
		const notice = await until("notification", () => workspaces.notifications.latestUnread(workspace));
		expect(notice.body === "smoke-notice", `notification body is "${notice.body}"`);
		expect(workspace.layout.attentionViews().includes(shell), "terminal tab is not flagged");
		await sleep(200);
		// Behind another workspace: its tab is marked, with the notice's words in its tooltip. (On Windows the
		// agent-state check's "waiting" is still on this terminal, and outranks the notice as the mark.)
		const tab = tabOf(workspaces, workspace);
		expect(tab?.dataset.state === (isWindows ? "waiting" : "unread") && tab.title.includes("smoke-notice"), `the workspace's tab is "${tab?.dataset.state}" with the tooltip "${tab?.title}"`);
		expect(workspaces.notifications.jumpToUnread(), "nothing to jump to");
		expect(workspaces.current === workspace, "jump did not switch workspace");
		await until("marked read", () => workspaces.notifications.unreadCount === 0, 3000);
		// The other notification forms: a ConEmu progress report (not a message),
		// OSC 777 with a title (ended by ESC \ instead of BEL), and kitty's OSC 99.
		// kitty's in base64 (e=1), cut inside a character: the two halves join up again.
		const splitBytes = new TextEncoder().encode("smoke-通知");
		const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
		// kitty's in two chunks as well: the title, then (p=body) the body, gathered into one notice
		// (a query in between, "p=alive", neither ends it nor shows; the buttons' last chunk ends it).
		const sequences = ["\x1b]9;4;1;50\x07", "\x1b]777;notify;T;smoke-777\x1b\\", "\x1b]99;i=1;smoke-99\x07", "\x1b]99;i=7:d=0;smoke-99-title\x1b\\", "\x1b]99;i=7:p=alive;\x1b\\", "\x1b]99;i=7:d=0:p=body;smoke-99-body\x1b\\", "\x1b]99;i=7:p=buttons;Open\x1b\\", `\x1b]99;i=8:d=0:e=1;${base64(splitBytes.slice(0, 8))}\x1b\\`, `\x1b]99;i=8:e=1;${base64(splitBytes.slice(8))}\x1b\\`];
		shell.send(
			isWindows
				? `Write-Host -NoNewline "${sequences.map((each) => [...each].map((ch) => (ch < " " ? `$([char]${ch.charCodeAt(0)})` : ch)).join("")).join("")}"\r`
				: `printf '${sequences.map((each) => each.replace(/\x1b/g, "\\033").replace(/\x07/g, "\\007").replace(/\\$/, "\\\\")).join("")}'\r`,
		);
		const notices = () => workspaces.notifications.notices.filter((notice) => notice.owner === workspace);
		await until("OSC 99 notification", () => notices().some((notice) => notice.body === "smoke-99"));
		const titled = notices().find((notice) => notice.body === "smoke-777");
		expect(titled?.title === "T", `OSC 777 gave ${JSON.stringify(titled && { title: titled.title, body: titled.body })}`);
		await until("kitty's chunked notification", () => notices().some((notice) => notice.body === "smoke-99-body"), 5000).catch(() => null);
		const kitty = notices().filter((notice) => notice.body.startsWith("smoke-99-") || notice.title.startsWith("smoke-99-"));
		expect(kitty.length === 1 && kitty[0]!.title === "smoke-99-title" && kitty[0]!.body === "smoke-99-body", `kitty's chunks gave ${JSON.stringify(kitty.map((notice) => ({ title: notice.title, body: notice.body })))}`);
		const joined = await until("kitty's base64 notification", () => notices().some((notice) => notice.body === "smoke-通知"), 5000).catch(() => false);
		expect(joined, "kitty's base64 chunks cut inside a character did not join up");
		const progress = notices().filter((notice) => notice.body.includes("4;1;50"));
		expect(progress.length === 0, "a progress report (OSC 9;4) became a notification");
		// Leaving the shell closes its tab, like cmux. Also when output is still waiting for the view
		// (held here, as for a slow view): it goes out first, then the "exit" that closes the tab.
		shell.holdOutput(true);
		// Computed, so the echo of the typed line does not count as the output.
		shell.send(isWindows ? 'Write-Host ("smoke-last-" + (6*7)); exit\r' : "echo smoke-last-$((6*7)); exit\r");
		// The tab knows the shell is gone before its last output is in: `verterm send` must not say its keys went
		// anywhere. (PowerShell can take seconds to end on a busy machine: waited for, not a fixed time.)
		await until("the tab knows that its shell has exited", () => !shell.connected());
		await sleep(1500); // time for an "exit" that did not wait to close the tab
		const open = workspaces.terminals(workspace).length;
		expect(open > 0, "the tab closed while the shell's last output was still held back");
		expect(open === 1, `${open} terminals are open: an earlier check left one behind`);
		shell.holdOutput(false);
		await until("tab closes when the shell exits", () => workspaces.terminals(workspace).length === 0, 8000);
		expect(shell.output().includes("smoke-last-42"), "the output held back when the shell exited did not reach the view");
		workspaces.close(workspace);
		return "OSC 9 from a background terminal -> unread notice, flagged tab, sidebar text; jump-to-unread switched and cleared it; OSC 777 (title + body) and OSC 99 (also in chunks) notify, OSC 9;4 progress does not; `exit` closed the tab, also with output held back";
	});

	await check("early-input", async () => {
		// Keys typed while the shell is still starting (the socket is open, "ready" not in yet; on
		// Windows the ConPTY library loads first) reach the shell once it has started. "slow=1"
		// (smoke runs only) holds the start for a second, so the keys always come first.
		smokeTerminals.slowStart = true;
		const socket = files.ptySocket(80, 24);
		smokeTerminals.slowStart = false;
		const decoder = new TextDecoder();
		let text = "";
		let readyAt = 0;
		socket.onmessage = (event: MessageEvent) => {
			if (typeof event.data === "string" && (JSON.parse(event.data) as { type?: string }).type === "ready") readyAt ||= performance.now();
			else text += decoder.decode(event.data as ArrayBuffer, { stream: true });
		};
		try {
			await new Promise<void>((resolve, reject) => {
				socket.onopen = () => resolve();
				socket.onerror = () => reject(new Error("the terminal socket did not open"));
			});
			const openedAt = performance.now();
			socket.send(JSON.stringify({ type: "input", data: isWindows ? 'Write-Output ("EARLY_" + (6*7))\r' : "echo EARLY_$((6*7))\r" }));
			await until("the early keys reached the shell", () => text.includes("EARLY_42"), 20_000);
			// The keys went in before the shell started only if the start was held: "ready" came well after.
			expect(readyAt - openedAt >= 700, `"ready" came ${Math.round(readyAt - openedAt)} ms after the socket opened: the slow start did not hold the shell`);
		} finally {
			socket.close();
		}
		// The same through a terminal tab: the view keeps what is typed before "ready" and sends it after.
		smokeTerminals.slowStart = true;
		let tab: TerminalTab;
		try {
			layout.newTerminal();
			tab = layout.activeView as TerminalTab;
			// Started now even if this workspace is not the one in front (a terminal starts when first shown).
			tab.startNow();
			tab.send(isWindows ? 'Write-Output ("TABEARLY_" + (6*7))\r' : "echo TABEARLY_$((6*7))\r");
			await withTimeout(tab.whenReady, 20_000, "the slow terminal's shell");
		} finally {
			smokeTerminals.slowStart = false;
		}
		await until("keys typed in the tab before ready reached the shell", () => tab.output().includes("TABEARLY_42"), 20_000);
		tab.send("exit\r");
		await until("the slow terminal closes", () => !layout.views().includes(tab), 10_000);
		return "typed before the shell was ready, on a bare socket and in a tab; both arrived";
	});

	await check("control-text", async () => {
		// What `verterm status set` and `notify` accept: writing (emoji joined with ZWJ, Persian with ZWNJ,
		// subdivision flags) passes; what could garble or disguise a line (breaks, bidi overrides) does not.
		const verdict = (text: string) => (typeof parseControlRequest({ op: "status-set", key: "k", text }) === "string" ? "refused" : "taken");
		const taken = ["🧑\u200d💻 building", "می\u200cخواهم", "क्\u200dष", "🏴\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}"];
		// Tags and joiners out of place could carry text no one sees ("ok" + tag-encoded words).
		const refused = ["a\nb", "a\u0007b", "a\u202eb", "a\u2066b", "ok\u{e0069}\u{e0067}", "ok\u{1f3f4}\u{e0073}\u{e0065}\u{e0063}\u{e0072}\u{e0065}\u{e0074}\u{e007f}", "ok\u{1f3f4}\u{e0069}\u{e0067}\u{e006e}\u{e006f}\u{e0072}\u{e0065}\u{e0020}\u{e0061}\u{e006c}\u{e006c}\u{e007f}", "a\u200d", "a \u200c b", "o\u200dk"];
		for (const text of taken) expect(verdict(text) === "taken", `${JSON.stringify(text)} was refused`);
		for (const text of refused) expect(verdict(text) === "refused", `${JSON.stringify(text)} was taken`);
		const long = parseControlRequest({ op: "split", direction: "right", command: "x".repeat(MAX_SEND_TEXT + 1) });
		expect(typeof long === "string" && long.includes("too long"), `a too-long command was refused with "${String(long)}"`);
		return `${taken.length} kinds of writing taken, ${refused.length} control characters refused, a too-long command told as such`;
	});

	await check("control", async () => {
		// The `verterm` command (src/bun/control.ts), run in a terminal as a script would.
		// Its output is checked by sums, so a match means the command ran (the typed line has none).
		const { workspace } = workspaces.create(boot.root);
		const terminalsOf = () => workspaces.terminals(workspace);
		try {
			const [shell] = terminalsOf();
			await withTimeout(shell!.whenReady, 30_000, "terminal ready");
			// A page cannot call it: it has no key (the page's token is not the key), and a page's request carries an Origin.
			const fromPage = await fetch("/control", { method: "POST", headers: { "content-type": "application/json" }, body: '{"op":"list"}' });
			expect(fromPage.status === 403 || fromPage.status === 401, `a request from the page got ${fromPage.status}`);

			shell!.send(
				isWindows
					? `verterm status set smoke ("CTRL_" + (1+1)); verterm list --json; Write-Output ("PANE_" + $env:VERTERM_PANE_ID); Write-Output ("LISTED_" + (2+2))\r`
					: `verterm status set smoke CTRL_$((1+1)); verterm list --json; echo PANE_$VERTERM_PANE_ID; echo LISTED_$((2+2))\r`,
			);
			await until("the commands ran", () => (shell!.output().includes("LISTED_4") ? true : null));
			const out = shell!.output();
			expect(out.includes(`PANE_${shell!.scrollbackId}`), "VERTERM_PANE_ID is not the tab's id");
			expect(out.includes(`"id": "${shell!.scrollbackId}"`), "verterm list does not show the pane");
			await until("the status line", () => (workspace.status.get("smoke") === "CTRL_2" ? true : null));
			await sleep(200);
			const shown = [...document.querySelectorAll("#workspace-info .script-status")].map((el) => el.textContent);
			expect(shown.includes("CTRL_2"), `the sidebar shows ${JSON.stringify(shown)}`);
			await shot("control-status");
			// Windows: run from cmd.exe, verterm.cmd (which goes to its own folder) leaves the caller's folder as it was
			// (setlocal). !CD! is read when the echo runs (delayed expansion), after verterm.cmd returned.
			if (isWindows) {
				shell!.send(`cmd /v:on /c "cd /d %TEMP% & verterm list >NUL & echo CMDCWD_!CD!_END"\r`);
				// The typed line comes back too (with "!CD!", possibly coloured): only a folder counts as the answer.
				const cwd = await until("verterm from cmd.exe", () => [...shell!.output().matchAll(/CMDCWD_([A-Za-z]:[^\r\n!]*?)_END/g)].at(-1)?.[1] ?? null);
				expect(!/\\\.verterm\\bin$/i.test(cwd), `verterm.cmd moved cmd.exe's folder to ${cwd}`);
			}

			// Split beside the shell, with a command; then type into the new pane from the first.
			shell!.send(isWindows ? "verterm split right\r" : "verterm split right --cmd 'echo SPLIT_$((2+3))'\r");
			const added = await until("the new pane", () => terminalsOf().find((view) => view !== shell));
			await withTimeout(added.whenReady, 30_000, "new pane ready");
			expect(workspace.layout.paneCount === 2, `split gave ${workspace.layout.paneCount} pane(s)`);
			if (!isWindows) await until("the split's command ran", () => (added.output().includes("SPLIT_5") ? true : null));
			// No double quotes: PowerShell hands the text to verterm.cmd, and cmd.exe would garble them.
			const typed = isWindows ? "Write-Output SENT_$(4+4)" : "echo SENT_$((4+4))";
			shell!.send(`verterm send --pane ${added.scrollbackId} '${typed}'; verterm send-key --pane ${added.scrollbackId} enter\r`);
			await until("typed into the other pane", () => (added.output().includes("SENT_8") ? true : null));

			// The same from a workspace in the background (how an agent mostly calls it): split, and type into the new pane.
			workspaces.switchTo(first);
			added.send(`verterm split down; ${isWindows ? 'Write-Output ("BACK_" + (5+5))' : "echo BACK_$((5+5))"}\r`);
			await until("the split from the background", () => (added.output().includes("BACK_10") ? true : null));
			const behind = await until("the pane split in the background", () => terminalsOf().find((view) => view !== shell && view !== added));
			expect((workspace.layout.paneCount as number) === 3, `split in the background gave ${workspace.layout.paneCount} pane(s)`);
			const typedBehind = isWindows ? "Write-Output SENT_$(6+6)" : "echo SENT_$((6+6))";
			added.send(`verterm send --pane ${behind.scrollbackId} '${typedBehind}'; verterm send-key --pane ${behind.scrollbackId} enter\r`);
			await until("typed into the pane in the background", () => (behind.output().includes("SENT_12") ? true : null));
			workspaces.switchTo(workspace);

			// A notice, and a cleared status; a wrong pane is refused with a reason.
			workspaces.notifications.forget(() => true);
			shell!.send(`verterm notify --title T --body smoke-control; verterm status clear smoke; verterm send --pane ${"0".repeat(32)} x; ${isWindows ? 'Write-Output ("CODE_" + $LASTEXITCODE)' : "echo CODE_$?"}\r`);
			await until("the refusal", () => (shell!.output().includes("CODE_1") ? true : null));
			expect(shell!.output().includes("no pane"), "a wrong pane was not refused with a reason");
			const notice = workspaces.notifications.notices.find((each) => each.owner === workspace && each.body === "smoke-control");
			expect(notice?.title === "T", `the notice is ${JSON.stringify(notice && { title: notice.title, body: notice.body })}`);
			expect(!workspace.status.has("smoke"), "status clear left the line");

			// Outside verTerm (no VERTERM_BUN), the launcher says so and exits 1.
			shell!.send(
				isWindows
					? '$vtb = $env:VERTERM_BUN; Remove-Item Env:VERTERM_BUN; verterm list; Write-Output ("OUTSIDE_" + $LASTEXITCODE); $env:VERTERM_BUN = $vtb\r'
					: "env -u VERTERM_BUN verterm list; echo OUTSIDE_$?\r",
			);
			await until("the run outside verTerm", () => (shell!.output().includes("OUTSIDE_1") ? true : null));
			// ConPTY redraws a line that wraps with cursor moves (and may move over spaces),
			// and can print the character at the wrap twice: compare the text without escape
			// sequences, spaces or a doubled character.
			const said = shell!
				.output()
				.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b./g, "")
				.replace(/\s+/g, "")
				.replace(/(.)\1+/g, "$1");
			expect(said.includes("notinaverTermterminal"), `the launcher did not say it is outside verTerm (ends ${JSON.stringify(said.slice(-160))})`);
		} finally {
			workspaces.close(workspace);
			workspaces.switchTo(first);
		}
		return "verterm status, list, split (with its command on POSIX), send and send-key to another pane (also from a workspace in the background), notify, and a refused wrong pane all work from a shell; without VERTERM_BUN the launcher says it is outside verTerm and exits 1; VERTERM_PANE_ID names the tab; the page itself is turned away";
	});

	await check("browser", async () => {
		workspaces.switchTo(first);
		const urlIn = (tab: { state?: () => unknown }) => (tab.state?.() as { url?: string } | null)?.url;
		// A new tab is the start page (no native view yet): clock, search box and
		// the shortcut cards from the settings.
		const blank = workspaces.openBrowser(first);
		await sleep(100);
		const start = blank.el.querySelector<HTMLElement>(".browser-start");
		const cards = [...blank.el.querySelectorAll<HTMLElement>(".browser-start-card")];
		const shortcuts = boot.config.browser.shortcuts.filter((item) => item.trim()).slice(0, 3);
		expect(
			start && !start.hidden && start.getBoundingClientRect().height > 200 && blank.el.querySelector(".browser-start-time")?.textContent && blank.el.querySelector(".browser-start-search"),
			"the new tab does not show the start page with a clock and a search box",
		);
		expect(cards.length === shortcuts.length, `start page shows ${cards.length} cards for ${shortcuts.length} shortcuts`);
		// Cards line up with the search box at both ends: three on one row, or one per row when
		// the pane is too narrow (never two and one). All the same size;
		// and the content sits a little above the middle (more room below than above).
		const boxRect = blank.el.querySelector<HTMLElement>(".browser-start-box")!.getBoundingClientRect();
		const cardRects = cards.map((card) => card.getBoundingClientRect());
		const oneRow = cardRects.every((rect) => Math.abs(rect.top - cardRects[0]!.top) < 1);
		const stacked = cardRects.every((rect) => Math.abs(rect.left - boxRect.left) < 1 && Math.abs(rect.right - boxRect.right) < 1);
		expect(cardRects.length < 2 || oneRow || stacked, `cards are neither on one row nor one per row: ${cardRects.map((rect) => `${Math.round(rect.left)},${Math.round(rect.top)}`).join(" ")}`);
		if (cardRects.length === 3 && oneRow) {
			const [left, , right] = cardRects as [DOMRect, DOMRect, DOMRect];
			expect(
				Math.abs(left.left - boxRect.left) < 1 && Math.abs(right.right - boxRect.right) < 1,
				`cards span ${Math.round(left.left)}-${Math.round(right.right)}, the search box ${Math.round(boxRect.left)}-${Math.round(boxRect.right)}`,
			);
			expect(
				cardRects.every((rect) => Math.abs(rect.width - left.width) < 1 && Math.abs(rect.height - left.height) < 1),
				`cards differ in size: ${cardRects.map((rect) => `${Math.round(rect.width)}x${Math.round(rect.height)}`).join(", ")}`,
			);
		}
		const pageRect = start!.getBoundingClientRect();
		const head = blank.el.querySelector<HTMLElement>(".browser-start-head")!.getBoundingClientRect();
		const last = cardRects.at(-1) ?? boxRect;
		const above = head.top - pageRect.top;
		const below = pageRect.bottom - last.bottom;
		expect(above < below, `the start page's content sits low: ${Math.round(above)}px above, ${Math.round(below)}px below`);
		await shot("browser-start");
		expect(!blank.el.querySelector("electrobun-webview, iframe"), "a native page was created for an empty tab");
		closeFront();
		// The cards follow the setting: one site gives one card, named after it.
		const savedShortcuts = boot.config.browser.shortcuts;
		boot.config.browser.shortcuts = ["example.com/docs"];
		try {
			const single = workspaces.openBrowser(first);
			await sleep(100);
			const names = [...single.el.querySelectorAll(".browser-start-card-title")].map((card) => card.textContent);
			expect(names.length === 1 && names[0] === "example.com", `start page cards after changing the setting: ${JSON.stringify(names)}`);
			closeFront();
		} finally {
			boot.config.browser.shortcuts = savedShortcuts;
		}
		// The start page's own controls: the search box, the reload button and a card.
		const cardUrl = `${location.origin}/index.css?card`;
		boot.config.browser.shortcuts = [cardUrl];
		try {
			const tab = workspaces.openBrowser(first);
			await sleep(100);
			const urlOf = () => urlIn(tab);
			const search = () => tab.el.querySelector<HTMLInputElement>(".browser-start-search")!;
			const enter = (init: KeyboardEventInit, keyCode?: number) => {
				const event = new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true, ...init });
				// keyCode is not settable through the constructor everywhere.
				if (keyCode !== undefined) Object.defineProperty(event, "keyCode", { value: keyCode });
				search().dispatchEvent(event);
			};
			// The Enter that commits an IME conversion is not a search.
			search().value = "verterm smoke";
			enter({ isComposing: true });
			expect(urlOf() === "about:blank", `the Enter that commits a conversion (isComposing) navigated to ${urlOf()}`);
			enter({}, 229);
			expect(urlOf() === "about:blank" && !tab.el.querySelector("electrobun-webview, iframe"), `the Enter that commits a conversion (keyCode 229) navigated to ${urlOf()}`);
			// Reload on the start page draws it again (the typed text goes) and loads nothing.
			tab.el.querySelector<HTMLElement>('.viewer-bar button[title="再読み込み"]')!.click();
			expect(search().value === "" && urlOf() === "about:blank", `reload on the start page left "${search().value}" at ${urlOf()}`);
			// A card opens its site.
			tab.el.querySelector<HTMLElement>(".browser-start-card")!.click();
			expect(urlOf() === cardUrl && tab.el.querySelector<HTMLElement>(".browser-start")!.hidden, `clicking the card went to ${urlOf()}`);
			await withTimeout(tab.loaded, 25_000, "card navigation");
			closeFront();
			// A plain Enter goes where the box says (the app's own file: no network).
			const typed = workspaces.openBrowser(first);
			await sleep(100);
			const box = typed.el.querySelector<HTMLInputElement>(".browser-start-search")!;
			const boxUrl = `${location.origin}/index.css?search`;
			box.value = boxUrl;
			box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
			expect(urlIn(typed) === boxUrl, `Enter in the search box went to ${urlIn(typed)}`);
			await withTimeout(typed.loaded, 25_000, "search box navigation");
			closeFront();
			// A word that is not an address becomes a Google search (not loaded: the test stays off the network).
			const searched = normalizeUrl("verterm smoke");
			expect(searched === "https://www.google.com/search?q=verterm%20smoke", `a word in the search box becomes ${searched}`);
			// Words of which the first has a dot are words too; an address may go on after its host.
			for (const [typed, expected] of [
				["next.js 使い方", `https://www.google.com/search?q=${encodeURIComponent("next.js 使い方")}`],
				["package.json exports とは", `https://www.google.com/search?q=${encodeURIComponent("package.json exports とは")}`],
				["example.com", "https://example.com"],
				["example.com:8080/a?b=c", "https://example.com:8080/a?b=c"],
				["example.com/a b", "https://example.com/a b"],
			] as const) {
				expect(normalizeUrl(typed) === expected, `"${typed}" in the search box becomes ${normalizeUrl(typed)}`);
			}
		} finally {
			boot.config.browser.shortcuts = savedShortcuts;
		}
		// The page is opened with an overlay already up: it must stay hidden once
		// Electrobun has created the native view, and come back when it closes.
		overlayOpened();
		let view: ReturnType<typeof workspaces.openBrowser> | undefined;
		let url: string;
		try {
			view = workspaces.openBrowser(first, `${location.origin}/index.css`);
			url = await withTimeout(view.loaded, 25_000, "browser navigation");
			const native = view.el.querySelector("electrobun-webview") as (HTMLElement & { hidden: boolean; webviewId: number | null }) | null;
			if (native) {
				await until("native view created", () => native.webviewId !== null, 10_000);
				await sleep(100);
				expect(native.hidden === true, "the page was shown over an overlay opened while it started");
			}
		} finally {
			overlayClosed();
		}
		// Likewise a tab put behind another before its page has started.
		const behind = workspaces.openBrowser(first, `${location.origin}/index.css`);
		// A new tab opens in the same pane, in front of it.
		const cover = workspaces.openBrowser(first);
		try {
			expect(behind.el.offsetWidth === 0, "the new tab did not cover the starting one");
			await withTimeout(behind.loaded, 25_000, "background browser navigation");
			const native = behind.el.querySelector("electrobun-webview") as (HTMLElement & { hidden: boolean; webviewId: number | null }) | null;
			if (native) {
				await until("native view created", () => native.webviewId !== null, 10_000);
				await sleep(100);
				expect(native.hidden === true, "a page hidden behind another tab while it started was shown");
			}
		} finally {
			first.layout.revealView(cover);
			closeFront();
			first.layout.revealView(behind);
			closeFront();
			if (view) first.layout.revealView(view);
		}
		expect(/^https?:\/\//.test(url), `navigation reported "${url}" instead of a URL`);
		const address = view.el.querySelector<HTMLInputElement>(".address")?.value ?? "";
		expect(/^https?:\/\//.test(address), `address bar shows "${address}"`);
		await sleep(500);
		const surface = view.el.querySelector<HTMLElement>(".browser-surface")!;
		const page = surface.querySelector("electrobun-webview, iframe")!.getBoundingClientRect();
		const native = surface.querySelector("electrobun-webview") as (HTMLElement & { hidden: boolean }) | null;
		expect(!native || native.hidden === false, "the page stayed hidden after the overlay closed");
		const size = `${Math.round(page.width)}x${Math.round(page.height)}`;
		expect(
			Math.abs(page.height - surface.clientHeight) < 2 && page.height > 200,
			`page area is ${size} inside a ${surface.clientWidth}x${surface.clientHeight} pane`,
		);
		// In a workspace in the background, the page stays hidden even when its
		// tab is selected again there (it covered the workspace on screen).
		let background = "";
		if (native) {
			const { workspace: other, terminal: otherShell } = workspaces.create(boot.root);
			try {
				expect(native.hidden === true, "switching to another workspace left the page on screen");
				first.layout.revealView(view);
				await sleep(100);
				expect(native.hidden === true, "selecting the tab in a workspace in the background put its page over the one on screen");
			} finally {
				// Its shell is started before it is closed: closing a terminal still starting up
				// is not what this checks (and crashed Bun in CI).
				await withTimeout(otherShell.whenReady, 30_000, "the extra workspace's shell").catch(() => {});
				workspaces.close(other);
				workspaces.switchTo(first);
			}
			await until("page shown again with its workspace", () => native.hidden === false, 5_000);
			background = "; stays hidden while its workspace is in the background";
		}
		const engine = view.engine;
		// Back to the start page, the page is hidden; if it then moves on by
		// itself (the back button), it is shown again instead of the start page.
		if (native) {
			view.navigate("about:blank");
			const startPage = view.el.querySelector<HTMLElement>(".browser-start")!;
			expect(!startPage.hidden && native.hidden === true, "returning to the start page did not hide the page");
			// Reload there redraws the start page; reloading the hidden page would bring it back.
			// The native reload is counted (wrapped on the element, put back after), not waited for.
			const reloading = native as unknown as { reload(): void };
			const own = Object.getOwnPropertyDescriptor(reloading, "reload");
			let reloads = 0;
			const reload = reloading.reload.bind(native);
			reloading.reload = () => {
				reloads++;
				reload();
			};
			try {
				view.el.querySelector<HTMLElement>('.viewer-bar button[title="再読み込み"]')!.click();
			} finally {
				if (own) Object.defineProperty(reloading, "reload", own);
				else delete (reloading as { reload?: unknown }).reload;
			}
			expect(reloads === 0 && !startPage.hidden && native.hidden === true && urlIn(view) === "about:blank", `reload on the start page reloaded the hidden page ${reloads} time(s) (at ${urlIn(view)})`);
			(native as unknown as { loadURL(url: string): void }).loadURL(`${location.origin}/index.css?again`);
			await until("page shown again after it navigated", () => startPage.hidden && native.hidden === false, 15_000);
		}
		// Web pages must not get Electrobun's internal RPC bridge (it can run script in the app's view).
		if (engine === "webview") {
			const sandboxed = (surface.querySelector("electrobun-webview") as (HTMLElement & { sandbox?: boolean }) | null)?.sandbox;
			expect(sandboxed === true, `the page is not sandboxed (sandbox=${sandboxed})`);
		}
		closeFront();
		return `start page with ${cards.length} shortcut cards; ${engine} loaded ${url} at ${size}${engine === "webview" ? `, sandboxed, hidden under an overlay and behind another tab during start-up${background}` : ""}`;
	});

	await check("terminal-hidden", async () => {
		// A hidden terminal draws nothing (src/mainview/terminal-render.ts), but
		// everything it printed meanwhile must be on screen once it is shown.
		const background = hexChannels(boot.config.theme.background);
		/** Share of the canvas that is not the background colour (sampled). */
		const ink = () => {
			const canvas = terminal.el.querySelector("canvas")!;
			const { data } = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height);
			let inked = 0;
			let total = 0;
			for (let at = 0; at < data.length; at += 64) {
				total++;
				if (Math.abs(data[at]! - background[0]) + Math.abs(data[at + 1]! - background[1]) + Math.abs(data[at + 2]! - background[2]) > 48) inked++;
			}
			return inked / Math.max(1, total);
		};
		const percent = (share: number) => `${Math.round(share * 100)}%`;
		const clear = isWindows ? "Clear-Host\r" : "printf '\\033[H\\033[2J'\r";
		workspaces.switchTo(first);
		first.layout.revealView(terminal);
		terminal.send(clear);
		await sleep(600);
		// Showing the workspace repaints it whole, even if the window itself is
		// hidden or covered at the moment (then nothing else draws).
		workspaces.switchTo(first);
		const cleared = ink();
		expect(cleared < 0.15, `the cleared screen is ${percent(cleared)} inked`);
		const extra = workspaces.create(boot.root); // the first workspace, and its terminal, are now hidden
		expect(terminal.el.offsetWidth === 0, "the first workspace's terminal is still visible");
		// A screenful and more of reverse-video blanks, then a marker.
		terminal.send(
			isWindows
				? 'Write-Host ("$([char]27)[7m" + (" " * 20000) + "$([char]27)[0m"); echo "hidden-$(6*7)"\r'
				: "printf '\\033[7m%20000s\\033[0m\\n' ''; echo hidden-$((6*7))\r",
		);
		await until("output while hidden", () => terminal.output().includes("hidden-42"), 15_000);
		await sleep(600);
		const whileHidden = ink();
		workspaces.switchTo(first);
		workspaces.close(extra.workspace);
		const shown = await until("drawn when shown again", () => {
			const share = ink();
			return share > 0.5 ? share : 0;
		}, 5000).catch(() => ink());
		const screen = terminal.screenText();
		terminal.send(clear);
		expect(whileHidden < 0.15, `the hidden terminal was drawn (${percent(whileHidden)} of the canvas inked)`);
		expect(shown > 0.5, `output from while it was hidden is not drawn (${percent(shown)} of the canvas inked)`);
		expect(screen.includes("hidden-42"), "the output is not on the screen");
		return `nothing drawn while hidden (${percent(whileHidden)}); all of it drawn when shown (${percent(shown)})`;
	});

	await check("terminal-cleanup", async () => {
		// Closing a terminal tab, or its whole workspace, must end the shell.
		// Not on Windows: `kill -0` and `$$` are POSIX shell (see docs/platforms.md).
		if (isWindows) return "skipped on Windows (checked with POSIX shell commands)";
		const extra = workspaces.create(boot.root);
		extra.workspace.layout.newTerminal();
		const [kept, closed] = workspaces.terminals(extra.workspace);
		expect(kept && closed, "the second terminal tab did not open");
		const pidOf = async (shell: TerminalTab) => {
			await withTimeout(shell.whenReady, 30_000, "pty ready");
			await sleep(300);
			shell.send("echo pid=$$\r");
			return Number(await until("shell pid", () => /pid=(\d+)/.exec(shell.output())?.[1]));
		};
		/** Asked from the first workspace's shell; waits up to 10 s for the process to go. */
		let probes = 0;
		const running = async (pid: number, wait: boolean) => {
			const tag = `probe${++probes}-${pid}`;
			const loop = wait ? `for i in $(seq 1 50); do kill -0 ${pid} 2>/dev/null || break; sleep 0.2; done; ` : "";
			terminal.send(`${loop}kill -0 ${pid} 2>/dev/null; echo "${tag}=$((100+$?))"\r`);
			const status = await until(`process ${pid}`, () => new RegExp(`${tag}=(\\d+)`).exec(terminal.output())?.[1], 20_000);
			return status === "100";
		};
		const [keptPid, closedPid] = [await pidOf(kept), await pidOf(closed)];
		expect(await running(closedPid, false), `the probe does not see the running shell ${closedPid}`);
		extra.workspace.layout.closeView(closed);
		expect(!(await running(closedPid, true)), `the shell of a closed tab is still running (pid ${closedPid})`);
		workspaces.switchTo(first);
		workspaces.close(extra.workspace);
		expect(!(await running(keptPid, true)), `the shell of a closed workspace is still running (pid ${keptPid})`);
		return `closing a tab ended its shell (pid ${closedPid}); closing the workspace ended the other (pid ${keptPid})`;
	});

	await check("close-guard", async () => {
		// Closing must not lose work: a tab with unsaved edits or a running
		// command, or a workspace holding one, closes only on a second try.
		const { workspace, terminal: shell } = workspaces.create(boot.root);
		const own = workspace.layout;
		const scratch = workspace.files;
		const paths = ["smoke-unsaved-a.md", "smoke-unsaved-b.md"];
		const original = "# unsaved\n";
		const onDisk = async (path: string) => new TextDecoder().decode(await scratch.fileBytes(path));
		const openEdited = async (path: string) => {
			const opened = workspaces.openFile(workspace, path);
			await withTimeout(opened.loaded, 20_000, `load ${path}`);
			const view = opened.view as MarkdownTab;
			view.setMode("source");
			view.setText(`${original}edited\n`);
			expect(view.dirty, `editing ${path} did not mark it unsaved`);
			return view;
		};
		const toasts = (text: string) => [...document.querySelectorAll(".toast")].filter((el) => el.textContent?.includes(text)).length;
		try {
			for (const path of paths) {
				await scratch.fs({ op: "create-file", path });
				await scratch.writeText(path, original);
			}
			const a = await openEdited(paths[0]!);
			const b = await openEdited(paths[1]!);
			const anchor = workspaces.openFile(workspace, "sample.md");
			await withTimeout(anchor.loaded, 20_000, "load sample.md");
			// A notice from a tab that is then closed must not stay unread.
			workspaces.notifications.add(workspace, b, "smoke", "smoke-closed-tab");
			expect(workspaces.notifications.latestUnread(workspace)?.view === b, "the notice for the hidden tab is not unread");

			// "Close other tabs" with two unsaved tabs: one warning for both, then the second run closes them.
			const warned = toasts("タブが 2 件");
			own.closeOthers(anchor.view);
			expect(own.views().includes(a) && own.views().includes(b), "the first \"close other tabs\" discarded unsaved tabs");
			expect(toasts("タブが 2 件") === warned + 1, "\"close other tabs\" did not warn once for both unsaved tabs");
			own.closeOthers(anchor.view);
			expect(!own.views().includes(a) && !own.views().includes(b), "the second \"close other tabs\" did not close the unsaved tabs");
			expect(!workspaces.notifications.notices.some((notice) => notice.view === b), "the closed tab's notice is still listed");

			// Cmd+W on an unsaved tab: the first press only warns, the second discards.
			const c = await openEdited(paths[0]!);
			const count = own.tabCount;
			own.closeActive();
			expect(own.tabCount === count && own.activeView === c, "the first close discarded an unsaved tab");
			own.closeActive();
			expect(!own.views().includes(c), "the second close did not close the unsaved tab");

			// A command running in a terminal: the same (no foreground command is reported on Windows).
			let busy = "skipped the running command on Windows";
			if (!isWindows) {
				await withTimeout(shell.whenReady, 20_000, "terminal ready");
				shell.send("sleep 30\r");
				await until("foreground process", () => shell.status?.process === "sleep", 12_000);
				own.revealView(shell);
				const terminals = workspaces.terminals(workspace).length;
				own.closeActive();
				expect(workspaces.terminals(workspace).length === terminals, "the first close ended a running command");
				busy = "a running `sleep` held its terminal open";
			}

			// The workspace (its sidebar button): unsaved edits make the first click only warn.
			await openEdited(paths[1]!);
			const closeButton = () => document.querySelectorAll<HTMLElement>("#workspaces .workspace")[workspaces.list.indexOf(workspace)]?.querySelector<HTMLElement>(".workspace-close");
			await sleep(100); // the sidebar redraws in a microtask
			closeButton()!.click();
			expect(workspaces.list.includes(workspace), "closing a workspace with unsaved edits did not ask first");
			closeButton()!.click();
			expect(!workspaces.list.includes(workspace), "the second close did not close the workspace");
			for (const path of paths) expect((await onDisk(path)) === original, `${path} was written although its edits were discarded`);
			return `unsaved tabs survived the first close, "close other tabs" and the workspace's close button; the second try closed them and left the files as saved; ${busy}`;
		} finally {
			if (workspaces.list.includes(workspace)) workspaces.close(workspace);
			workspaces.switchTo(first);
			for (const path of paths) await scratch.fs({ op: "trash", path }).catch(() => {});
		}
	});

	await check("panes", async () => {
		const before = layout.paneCount;
		layout.split("row");
		layout.split("column");
		await sleep(800);
		expect(layout.paneCount === before + 2, `expected ${before + 2} panes, got ${layout.paneCount}`);
		const canvases = layout.el.querySelectorAll(".pane .terminal-host canvas").length;
		expect(canvases >= 3, `expected 3 terminals, got ${canvases}`);
		const terminals = layout.views().filter((view): view is TerminalTab => view.kind === "terminal");
		await Promise.all(terminals.map((view) => withTimeout(view.whenReady, 30_000, "split terminal ready")));
		const previousCursorBlink = boot.config.terminal.cursorBlink;
		boot.config.terminal.cursorBlink = true;
		const updateCursorBlink = () => {
			for (const workspace of workspaces.list) {
				for (const view of workspace.layout.views()) view.configChanged?.();
			}
		};
		updateCursorBlink();
		const paneFor = (view: TerminalTab) => view.el.closest<HTMLElement>(".pane");
		let extra: { workspace: Workspace; terminal: TerminalTab } | null = null;
		try {
			const focusedTerminal = terminals.find((view) => paneFor(view)?.classList.contains("focused"));
			const other = terminals.find((view) => paneFor(view) && paneFor(view) !== paneFor(focusedTerminal!));
			expect(focusedTerminal && other, "expected terminals in separate panes");
			expect(focusedTerminal.hooked().cursorBlink, "focused terminal cursor is not blinking");
			paneFor(other)!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			await sleep(50);
			expect(other.hooked().cursorBlink, "focused pane cursor is not blinking after switching panes");
			expect(terminals.every((view) => view === other || !view.hooked().cursorBlink), "an unfocused terminal cursor is blinking");

			paneFor(other)!.querySelector<HTMLElement>('.pane-actions [title="新しいブラウザーのタブ"]')!.click();
			expect(layout.activeView?.kind === "browser", "the browser tab did not become active");
			expect(!other.hooked().cursorBlink, "the terminal cursor is blinking while another tab is active");
			layout.closeActive();
			expect(layout.activeView === other && other.hooked().cursorBlink, "activating the terminal tab did not restore its cursor blink");

			extra = workspaces.create(boot.root);
			workspaces.switchTo(first);
			await withTimeout(extra.terminal.whenReady, 30_000, "background terminal ready");
			expect(!extra.terminal.hooked().cursorBlink, "an inactive workspace terminal cursor is blinking after startup");
			expect(document.activeElement !== extra.terminal.inputElement(), "an inactive workspace terminal stole input focus after startup");
			workspaces.switchTo(extra.workspace);
			expect(extra.terminal.hooked().cursorBlink, "showing a workspace did not start its terminal cursor blink");
			workspaces.switchTo(first);
			expect(!extra.terminal.hooked().cursorBlink, "hiding a workspace did not stop its terminal cursor blink");
			return `split right + down -> ${layout.paneCount} panes; pane, tab, and workspace focus changes blink only the active terminal`;
		} finally {
			if (extra && workspaces.list.includes(extra.workspace)) {
				workspaces.switchTo(first);
				workspaces.close(extra.workspace);
			}
			boot.config.terminal.cursorBlink = previousCursorBlink;
			updateCursorBlink();
		}
	});

	await check("pane-relayout", async () => {
		// Splitting a pane and closing one again only refits the terminals that
		// stay on screen (no repaint of every cell, #72): what they show must
		// still be drawn afterwards, also in the pane that was halved.
		workspaces.switchTo(first);
		const background = hexChannels(boot.config.theme.background);
		const ink = (view: TerminalTab) => {
			const canvas = view.el.querySelector("canvas");
			if (!canvas || canvas.width === 0) return 0;
			const { data } = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height);
			let inked = 0;
			let total = 0;
			for (let at = 0; at < data.length; at += 64) {
				total++;
				if (Math.abs(data[at]! - background[0]) + Math.abs(data[at + 1]! - background[1]) + Math.abs(data[at + 2]! - background[2]) > 48) inked++;
			}
			return inked / Math.max(1, total);
		};
		const shown = () => layout.visibleViews().filter((view): view is TerminalTab => view.kind === "terminal");
		const kept = shown();
		expect(kept.length >= 2, `expected at least 2 terminals on screen, got ${kept.length}`);
		await Promise.all(kept.map((view) => withTimeout(view.whenReady, 30_000, "pane terminal ready")));
		const filled = () => Math.min(...kept.map(ink));
		let before = 0;
		let after = 0;
		try {
			// Screens of reverse-video blanks: most of each canvas inked.
			for (const view of kept) {
				view.send(isWindows ? 'Write-Host ("$([char]27)[7m" + (" " * 20000) + "$([char]27)[0m")\r' : "printf '\\033[7m%20000s\\033[0m\\n' ''\r");
			}
			await until("terminals filled", () => filled() > 0.5, 10_000).catch(() => null);
			before = filled();
			layout.split("row"); // halves the focused pane, adds one
			const added = layout.activeView as TerminalTab;
			await withTimeout(added.whenReady, 30_000, "added terminal ready");
			layout.closeView(added); // closes it again: the halved pane grows back
			await sleep(600);
			after = filled();
		} finally {
			// Never leave the screens full of blanks for the checks after this one.
			for (const view of kept) view.clear?.();
		}
		expect(before > 0.5, `the terminals were not filled before the split (${Math.round(before * 100)}%)`);
		expect(after > 0.5, `a terminal is not drawn after a split and a close (${Math.round(after * 100)}% inked)`);
		return `terminals still drawn after a split and a close (${Math.round(before * 100)}% -> ${Math.round(after * 100)}% inked)`;
	});

	await check("kept-places", async () => {
		// What someone reads, presses or types stays where it is while things change around it.
		workspaces.switchTo(first);
		const front = layout.activeView;
		const preview = await open("sample.md");
		const added: TabView[] = [];
		const tree = first.explorer.el;
		try {
			const box = preview.el.querySelector<HTMLElement>(".viewer-scroll")!;
			await until("the preview is long enough", () => box.scrollHeight > box.clientHeight + 200);
			box.scrollTop = 150;
			tree.style.maxHeight = "60px";
			tree.scrollTop = 20;
			await sleep(200);
			expect(box.scrollTop === 150 && tree.scrollTop === 20, "the preview or the tree does not scroll");
			layout.split("column");
			added.push(layout.activeView!);
			expect(box.scrollTop === 150, `a split moved the preview to ${box.scrollTop}`);
			layout.closeView(added.pop()!);
			expect(box.scrollTop === 150, `closing a pane moved the preview to ${box.scrollTop}`);
			const other = workspaces.create(first.root).workspace;
			expect(workspaces.current === other && !tree.isConnected, "another workspace did not come to the front");
			workspaces.switchTo(first);
			workspaces.close(other);
			expect(tree.scrollTop === 20, `another workspace and back moved the tree to ${tree.scrollTop}`);

			// A tab's element outlives a redraw of its strip: a press on it still becomes a click.
			layout.revealView(preview);
			const tabs = () => [...layout.el.querySelectorAll(".tab")];
			const held = tabs();
			layout.markAttention(preview, false);
			layout.refresh(preview);
			expect(tabs().length === held.length && tabs().every((tab, index) => tab === held[index]), "a redraw replaced the tabs");
			expect(layout.el.querySelector(".tab .tab-dot"), "the redraw did not draw the dot");
			layout.revealView(preview);

			// A shortcut that acts on the panes closes what lies over them, and typing goes on there.
			commandPalette([{ title: "smoke", run: () => {} }]);
			await until("palette", () => document.querySelector(".palette-input"));
			const panes = layout.paneCount;
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "d", code: "KeyD", bubbles: true, cancelable: true, ...(isMac ? { metaKey: true } : { ctrlKey: true, shiftKey: true }) }));
			expect(layout.paneCount === panes + 1, "the shortcut did not split the pane under the palette");
			added.push(layout.activeView!);
			expect(!document.querySelector(".palette-input"), "the palette stayed over the panes that were split");

			// The same words twice: one toast.
			toast("smoke: 同じ知らせ");
			toast("smoke: 同じ知らせ");
			const copies = [...document.querySelectorAll(".toast")].filter((el) => el.textContent === "smoke: 同じ知らせ").length;
			expect(copies === 1, `the same toast shows ${copies} times`);
			return "a preview and the tree keep their place over a split, a closed pane and a workspace switch; tabs outlive a redraw; a split closes the palette; the same toast shows once";
		} finally {
			tree.style.maxHeight = "";
			for (const view of added) layout.closeView(view);
			layout.closeView(preview);
			if (front) layout.revealView(front);
		}
	});

	await check("layout", async () => {
		// The same UI at several window sizes and pane widths: nothing may be
		// drawn outside its own box, the window must never scroll sideways, and
		// every terminal's grid must match its pane.
		workspaces.switchTo(first);
		await open("sample.pdf");
		await open("docs/logo.svg");
		await open("sample.md");
		const problems: string[] = [];
		const inspect = (label: string) => {
			const bounds = document.body.getBoundingClientRect();
			const note = (text: string) => problems.push(`${label}: ${text}`);
			if (document.documentElement.scrollLeft !== 0 || document.body.scrollLeft !== 0 || document.body.scrollTop !== 0) note("the window is scrolled");
			const inside = (el: Element, box: DOMRect, what: string) => {
				const rect = el.getBoundingClientRect();
				if (rect.width === 0 && rect.height === 0) return;
				if (rect.left < box.left - 1 || rect.right > box.right + 1 || rect.top < box.top - 1 || rect.bottom > box.bottom + 1) {
					note(`${what} (${Math.round(rect.left)}..${Math.round(rect.right)} x ${Math.round(rect.top)}..${Math.round(rect.bottom)}) leaves its box (${Math.round(box.left)}..${Math.round(box.right)} x ${Math.round(box.top)}..${Math.round(box.bottom)})`);
				}
			};
			for (const id of ["sidebar", "stage", "filepanel"]) inside(document.getElementById(id)!, bounds, `#${id}`);
			for (const id of ["workspace-bar", "columns"]) inside(document.getElementById(id)!, bounds, `#${id}`);
			// Workspace tabs are all one size and terminal rows all one height, however much each has to show.
			const tabSizes = new Set([...document.querySelectorAll("#workspaces .workspace")].map((el) => `${Math.round(el.getBoundingClientRect().width)}x${Math.round(el.getBoundingClientRect().height)}`));
			if (tabSizes.size > 1) note(`workspace tabs differ in size: ${[...tabSizes].join(", ")}`);
			const rowHeights = new Set([...document.querySelectorAll("#groups .group-row")].map((el) => Math.round(el.getBoundingClientRect().height)));
			if (rowHeights.size > 1) note(`terminal rows differ in height: ${[...rowHeights].join(", ")}px`);
			const barBox = document.getElementById("workspace-bar")!.getBoundingClientRect();
			for (const el of document.querySelectorAll("#workspace-bar > *")) inside(el, barBox, `top bar ${el.className || el.id}`);
			const sidebarBox = document.getElementById("sidebar")!.getBoundingClientRect();
			for (const el of document.querySelectorAll("#sidebar .workspace-info, #sidebar .group-row, #sidebar .usage")) inside(el, sidebarBox, `sidebar ${el.className}`);
			// In a short window the usage panel scrolls: its rows are then judged sideways only.
			const usagePanel = document.getElementById("usage")!;
			const usageBox = usagePanel.scrollHeight > usagePanel.clientHeight + 1 ? new DOMRect(sidebarBox.x, -10_000, sidebarBox.width, 20_000) : sidebarBox;
			for (const el of usagePanel.querySelectorAll(".usage-meter > *")) inside(el, usageBox, `sidebar ${el.className}`);
			const panelBox = document.getElementById("filepanel")!.getBoundingClientRect();
			for (const el of document.querySelectorAll("#filepanel .files-head, #filepanel .files-head > *")) inside(el, panelBox, `file panel ${el.className || el.id}`);
			for (const pane of first.layout.el.querySelectorAll<HTMLElement>(".pane")) {
				const box = pane.getBoundingClientRect();
				inside(pane, document.getElementById("stage")!.getBoundingClientRect(), "pane");
				for (const el of pane.querySelectorAll(".pane-head, .tab-view:not([hidden]), .tab-view:not([hidden]) .viewer-bar")) {
					inside(el, box, el.className.toString());
				}
				// A sliver of a pane cannot hold its buttons; there they are cut off
				// at the pane's edge (checked above) instead of spilling over.
				if (box.width < 220) continue;
				for (const el of pane.querySelectorAll(".pane-actions, .tab-view:not([hidden]) .viewer-bar > *:not(.viewer-path)")) {
					inside(el, box, el.className.toString() || el.tagName.toLowerCase());
				}
				const host = pane.querySelector<HTMLElement>(".tab-view:not([hidden]) .terminal-host");
				const canvas = host?.querySelector("canvas");
				if (host && canvas && host.clientWidth > 40) {
					// Fitted: the grid fills the pane to within one cell, and never exceeds it.
					const slack = host.clientWidth - canvas.getBoundingClientRect().width;
					if (slack < -1 || slack > 14) note(`terminal grid is ${Math.round(canvas.getBoundingClientRect().width)}px wide in a ${host.clientWidth}px pane`);
				}
			}
		};
		const settle = async () => {
			await sleep(350); // resize observers, the terminal refit
		};
		const sizes: [number, number][] = [[window.innerWidth, window.innerHeight], [1024, 640], [760, 460]];
		const arrangements: [string, () => void][] = [
			["as is", () => {}],
			["narrow columns", () => {
				document.getElementById("sidebar")!.style.width = "170px";
				document.getElementById("filepanel")!.style.width = "210px";
			}],
			["wide columns", () => {
				document.getElementById("sidebar")!.style.width = "420px";
				document.getElementById("filepanel")!.style.width = "480px";
			}],
		];
		const widths = [document.getElementById("sidebar")!.style.width, document.getElementById("filepanel")!.style.width];
		try {
			for (const [width, height] of sizes) {
				// The body is the app's root box, so sizing it lays the app out as that window would.
				document.body.style.width = `${width}px`;
				document.body.style.height = `${height}px`;
				for (const [name, arrange] of arrangements) {
					arrange();
					await settle();
					inspect(`${width}x${height}, ${name}`);
				}
			}
		} finally {
			document.body.style.width = "";
			document.body.style.height = "";
			document.getElementById("sidebar")!.style.width = widths[0]!;
			document.getElementById("filepanel")!.style.width = widths[1]!;
			await settle();
		}
		expect(problems.length === 0, `${problems.length} problem(s): ${[...new Map(problems.map((text) => [text.replace(/^[^:]+: /, "").replace(/\d+/g, "#"), text])).values()].slice(0, 8).join(" | ")}`);
		return `${sizes.length} window sizes x ${arrangements.length} column widths with ${first.layout.paneCount} panes: nothing leaves its box, no sideways scroll, terminal grids match their panes`;
	});

	await check("window-resize", async () => {
		// The real window, resized as a user does (the "layout" check only sizes the
		// page): the page follows it, and nothing ends up outside it. Too narrow for
		// all three columns, the file panel and then the sidebar step aside.
		const before = await api.smokeWindowSize();
		// The frame includes the window's own border and title bar (Windows keeps the system ones).
		const border = { width: before.width - window.innerWidth, height: before.height - window.innerHeight };
		const body = document.body;
		const hiddenBefore = [body.classList.contains("sidebar-hidden"), body.classList.contains("filepanel-hidden")];
		body.classList.remove("sidebar-hidden", "filepanel-hidden");
		const outside = () =>
			["sidebar", "stage", "filepanel"]
				.map((id) => document.getElementById(id)!)
				.filter((el) => getComputedStyle(el).display !== "none")
				.filter((el) => el.getBoundingClientRect().left < -1 || el.getBoundingClientRect().right > window.innerWidth + 1 || el.getBoundingClientRect().bottom > window.innerHeight + 1)
				.map((el) => `#${el.id} ends at ${Math.round(el.getBoundingClientRect().right)}x${Math.round(el.getBoundingClientRect().bottom)}`);
		const resize = async (width: number, height: number) => {
			const frame = await api.smokeResize(width, height);
			const followed = await until(`the page follows the window resized to ${width}x${height}`, () => Math.abs(window.innerWidth - (frame.width - border.width)) <= 2, 5000).catch(() => false);
			await sleep(350); // resize observers, the terminal refit
			expect(followed, `the window is ${frame.width}x${frame.height} but the page is still ${window.innerWidth}x${window.innerHeight}`);
		};
		const visible = (id: string) => getComputedStyle(document.getElementById(id)!).display !== "none";
		const results: string[] = [];
		const sidebarEl = document.getElementById("sidebar")!;
		const sidebarStyle = sidebarEl.style.width;
		try {
			// Right at the edge of what fits (the widths come from the stylesheet): 2px either side.
			const fitsAll = document.getElementById("rail")!.offsetWidth + columnMin("sidebar") + 1 + columnMin("filepanel") + 1 + columns.stageMin();
			await resize(fitsAll + border.width + 2, 420);
			expect(visible("filepanel") && outside().length === 0, `at ${window.innerWidth}px (all three need ${fitsAll}px) the file panel is ${visible("filepanel") ? "shown" : "hidden"}: ${outside().join(", ")}`);
			await resize(fitsAll + border.width - 2, 420);
			expect(!visible("filepanel") && outside().length === 0, `at ${window.innerWidth}px (all three need ${fitsAll}px) the file panel is ${visible("filepanel") ? "shown" : "hidden"}: ${outside().join(", ")}`);
			results.push(`edge of ${fitsAll}px respected`);
			// A width the person gave the sidebar outlives its being hidden for want of room.
			sidebarEl.style.width = "300px";
			// Room for either side column, not for both.
			const middle = fitsAll - Math.round(columnMin("sidebar") / 2) - 1;
			// [width, sidebar shown, file panel shown]
			for (const [width, sidebar, panel] of [[Math.max(760, fitsAll + 6), true, true], [middle, true, false], [440, false, false]] as const) {
				await resize(width + border.width, 420);
				await shot(`window-${width}`);
				const problems = outside();
				expect(problems.length === 0, `at ${width}px: ${problems.join(", ")}`);
				expect(visible("sidebar") === sidebar && visible("filepanel") === panel, `at ${width}px the sidebar is ${visible("sidebar") ? "shown" : "hidden"} and the file panel ${visible("filepanel") ? "shown" : "hidden"}`);
				const panes = first.layout.el.getBoundingClientRect().width;
				expect(panes >= 290, `at ${width}px the panes are only ${Math.round(panes)}px wide`);
				results.push(`${width}px: ${[sidebar && "sidebar", panel && "file panel", `panes ${Math.round(panes)}px`].filter(Boolean).join(", ")}`);
				if (width !== middle) continue;
				// Closing the sidebar by hand makes room for the file panel; opening it again takes that back.
				body.classList.add("sidebar-hidden");
				await until("the file panel comes back when the sidebar is closed", () => visible("filepanel"), 3000);
				body.classList.remove("sidebar-hidden");
				await until("the file panel steps aside when the sidebar is opened", () => !visible("filepanel") && visible("sidebar"), 3000);
				const squeezed = outside();
				expect(squeezed.length === 0, `after closing and opening the sidebar at ${middle}px: ${squeezed.join(", ")}`);
			}
			// Hidden for want of room is not hidden by the person: the session remembers them shown, at their width.
			expect(!columns.hiddenByUser("sidebar") && !columns.hiddenByUser("filepanel"), "columns hidden for want of room would be saved as closed");
			expect(columnWidth(sidebarEl) === 300, `the hidden sidebar's width would be saved as ${columnWidth(sidebarEl)}px, not 300px`);
			// Opened by hand while there is no room: over the panes, inside the window.
			body.classList.remove("filepanel-hidden");
			await sleep(200);
			const overlay = document.getElementById("filepanel")!.getBoundingClientRect();
			expect(visible("filepanel") && overlay.right <= window.innerWidth + 1 && overlay.left >= 0, `the file panel opened at 440px spans ${Math.round(overlay.left)}..${Math.round(overlay.right)}`);
			expect(first.layout.el.getBoundingClientRect().width >= 290, "opening the file panel squeezed the panes");
			await shot("window-overlay");
			// A click on the panes puts it away for now; it is still the person's to have.
			document.getElementById("stage")!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
			await until("the file panel steps aside when the panes are clicked", () => !visible("filepanel"), 3000);
			expect(!columns.hiddenByUser("filepanel"), "the file panel put away by a click would be saved as closed");
			body.classList.remove("filepanel-hidden");
			await sleep(100);
			body.classList.add("filepanel-hidden");
			expect(columns.hiddenByUser("filepanel"), "the file panel the person closed would be saved as shown");
			// Wide again: what stepped aside comes back; what the person closed stays closed.
			await resize(Math.round(before.width), Math.round(before.height));
			expect(visible("sidebar"), "the sidebar did not come back with the room for it");
			expect(!visible("filepanel"), "the file panel the person closed came back");
			results.push("a file panel opened at 440px lay over the panes; widening brought the sidebar back");
		} finally {
			await api.smokeResize(Math.round(before.width), Math.round(before.height)).catch(() => null);
			sidebarEl.style.width = sidebarStyle;
			body.classList.toggle("sidebar-hidden", hiddenBefore[0]);
			body.classList.toggle("filepanel-hidden", hiddenBefore[1]);
			await sleep(350);
		}
		return results.join("; ");
	});

	await check("tex-build", async () => {
		// Reading a LuaLaTeX .log: the error in the \input file, warnings with their lines.
		const log = [
			"This is LuaHBTeX, Version 1.17.0 (TeX Live 2024)",
			"(./main.tex",
			"(/usr/local/texlive/2024/texmf-dist/tex/latex/base/article.cls",
			"(/usr/local/texlive/2024/texmf-dist/tex/latex/base/size10.clo))",
			"(./chapter.tex",
			"! Undefined control sequence.",
			"l.3 \\foo",
			"",
			")",
			"LaTeX Warning: Reference `sec:x' on page 1 undefined on input line 12.",
			"",
			"Package hyperref Warning: Token not allowed in a PDF string (Unicode):",
			"(hyperref)                removing `math shift' on input line 20.",
			"",
			"Overfull \\hbox (12.3pt too wide) in paragraph at lines 30--32",
			"[]\\TU/lmr/m/n/10 text|",
			"",
			")",
		].join("\n");
		const parsed = parseTexLog(log);
		expect(
			parsed.errors.length === 1 && parsed.errors[0]!.file === "./chapter.tex" && parsed.errors[0]!.line === 3 && parsed.errors[0]!.message === "Undefined control sequence",
			`the error was read as ${JSON.stringify(parsed.errors)}`,
		);
		const lines = parsed.warnings.map((warning) => `${warning.file}:${warning.line}`).join(", ");
		expect(lines === "./main.tex:12, ./main.tex:20, ./main.tex:30", `the warnings were read as ${lines}`);
		expect(parsed.warnings[1]!.message.includes("removing `math shift'"), "a warning's continuation line was lost");
		const args = splitCommand(`latexmk -lualatex "my dir/a b" c\\ d 'e f'`);
		expect(JSON.stringify(args) === JSON.stringify(["latexmk", "-lualatex", "my dir/a b", "c d", "e f"]), `the command was split as ${JSON.stringify(args)}`);
		const windowsPath = splitCommand(String.raw`C:\texlive\bin\lualatex.exe -synctex=1 "C:\My Files\run.cmd"`);
		expect(
			JSON.stringify(windowsPath) === JSON.stringify([String.raw`C:\texlive\bin\lualatex.exe`, "-synctex=1", String.raw`C:\My Files\run.cmd`]),
			`a Windows path was split as ${JSON.stringify(windowsPath)}`,
		);
		expect(texRootComment("% !TeX root = ../main.tex\n\\section{x}") === "../main.tex" && texRootComment("\\section{x}") === null, "the %!TEX root comment was not read");
		// The build itself needs a stand-in for TeX (CI has none): a sh script.
		if (isWindows) return "log, command line and %!TEX root read; the build is not run on Windows (its stand-in for TeX is a sh script)";

		const command = boot.config.tex.command;
		const opened: TabView[] = [];
		const hidden = ["sidebar-hidden", "filepanel-hidden"].filter((name) => !document.body.classList.contains(name));
		try {
			boot.config.tex.command = "sh fake-tex.sh";
			await api.saveConfig(boot.config);
			await files.fs({ op: "create-dir", path: "smoke-tex" });
			// Takes a second, so "updating" can be seen. "BROKEN" in the chapter fails the build.
			await files.writeText(
				"smoke-tex/fake-tex.sh",
				'sleep 1\nname="${1%.tex}"\nif grep -q BROKEN chapter.tex; then cp error.log.txt "$name.log"; exit 1; fi\ncp ../sample.pdf "$name.pdf" && cp ok.log.txt "$name.log"\n',
			);
			await files.writeText("smoke-tex/ok.log.txt", "(./main.tex (./chapter.tex\nLaTeX Warning: Reference `smoke' on page 1 undefined on input line 2.\n\n))\n");
			await files.writeText("smoke-tex/error.log.txt", "(./main.tex (./chapter.tex\n! Undefined control sequence.\nl.3 \\BROKEN\n\n))\n");
			await files.writeText("smoke-tex/main.tex", "\\documentclass{article}\n\\begin{document}\n\\input{chapter}\n\\end{document}\n");
			const good = "%!TEX root = main.tex\nSee \\ref{smoke}.\nText.\n";
			await files.writeText("smoke-tex/chapter.tex", good);
			// Room for the PDF beside the editor (in a pane too narrow for two it becomes a tab behind it).
			for (const name of hidden) document.body.classList.add(name);
			const tex = (await open("smoke-tex/chapter.tex")) as TextTab;
			opened.push(tex);
			expect(tex.tex, "a .tex tab has no build");
			const build = tex.tex;
			const settle = (what: string) => withTimeout(build.settled(), 30_000, what);

			// The first build opens the PDF beside the editor, which keeps the focus.
			await tex.save?.();
			await settle("first build");
			const pdf = (await until("the PDF opened beside", () => layout.findByKey(fileKey(files.id, "smoke-tex/main.pdf")), 5000).catch(() => {
				throw new Error(`the PDF did not open after the first build (banner: "${build.banner.textContent}")`);
			})) as PdfTab;
			opened.push(pdf);
			expect(layout.visibleViews().includes(tex) && layout.visibleViews().includes(pdf), "the PDF covered the editor");
			expect(layout.activeView === tex, `the focus moved off the editor to ${layout.activeView?.title}`);
			await withTimeout(pdf.firstPage, 40_000, "the built PDF's first page");
			const banner = build.banner;
			const title = () => banner.querySelector(".tex-banner-title")?.textContent ?? "";
			expect(!banner.hidden && banner.classList.contains("warnings") && title() === "警告 1 件", `the warnings banner shows "${title()}"`);
			const toggle = [...banner.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "一覧を開く");
			expect(toggle, "the warnings banner has no button to open the list");
			toggle.click();
			const row = banner.querySelector<HTMLButtonElement>("button.tex-issue");
			expect(row && !row.closest<HTMLElement>(".tex-issues")!.hidden && row.textContent!.startsWith("2 行目"), `the warning row reads "${row?.textContent}"`);
			row.click();
			const activeLine = () => tex.el.querySelector(".cm-activeLine")?.textContent ?? "";
			await until("the warning took the cursor to its line", () => activeLine().startsWith("See"), 5000);
			await shot("tex-warnings");

			// A failed build keeps the PDF as it was (not reloaded) and says where it failed.
			const scroller = pdf.el.querySelector<HTMLElement>(".pdf-view")!;
			// Zoom in until it scrolls (the panes left by earlier checks can be small).
			for (let step = 0; step < 12 && scroller.scrollHeight <= scroller.clientHeight + 200; step++) {
				const before = scroller.scrollHeight;
				pdf.zoom?.(1);
				await until("zoom in", () => scroller.scrollHeight > before, 5000).catch(() => {});
			}
			await until("the PDF can scroll", () => scroller.scrollHeight > scroller.clientHeight + 200, 5000).catch(() => {
				const page = pdf.el.querySelector<HTMLElement>(".pdf-page");
				throw new Error(
					`the PDF cannot scroll: view ${scroller.clientWidth}x${scroller.clientHeight}, content ${scroller.scrollHeight}, ${pdf.el.querySelectorAll(".pdf-page").length} pages of ${page?.offsetWidth}x${page?.offsetHeight}, window ${innerWidth}x${innerHeight}, panes ${layout.paneCount}`,
				);
			});
			scroller.scrollTop = Math.round((scroller.scrollHeight - scroller.clientHeight) / 2);
			const scrolled = scroller.scrollTop;
			const oldPage = pdf.el.querySelector<HTMLElement>(".pdf-page")!;
			tex.setText(`${good}\\BROKEN\n`);
			await tex.save?.();
			const updating = pdf.el.querySelector<HTMLElement>(".pdf-updating")!;
			await until("the PDF says it is updating", () => !updating.hidden, 5000);
			await settle("failing build");
			expect(updating.hidden && !pdf.holdReload, "the PDF still says it is updating after the build");
			expect(!banner.hidden && banner.classList.contains("errors"), "a failed build shows no error banner");
			const errorRow = banner.querySelector<HTMLButtonElement>("button.tex-issue");
			expect(errorRow?.textContent === "3 行目: Undefined control sequence", `the error row reads "${errorRow?.textContent}"`);
			await sleep(1600); // a poll of the watcher (1.5 s): it must not load the failed build's PDF either
			expect(oldPage.isConnected, "the PDF was reloaded after a failed build");
			await shot("tex-error");

			// Fixed: the PDF is reloaded where it was scrolled to.
			tex.setText(good);
			await tex.save?.();
			await settle("fixed build");
			// The reload replaces the pages a moment after the build is reported done.
			await until("the PDF reloaded after the build succeeded", () => !oldPage.isConnected, 15_000).catch(() => {});
			expect(!oldPage.isConnected, "the PDF was not reloaded after the build succeeded");
			expect(Math.abs(scroller.scrollTop - scrolled) <= 2, `reloading moved the PDF from ${scrolled}px to ${scroller.scrollTop}px`);
			expect(!banner.hidden && title() === "警告 1 件", `after the fix the banner shows "${title()}"`);

			// The same warnings again: a closed banner stays closed.
			[...banner.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "閉じる")!.click();
			await tex.save?.();
			await settle("build with the same warnings");
			expect(banner.hidden, "the same warnings put the banner up again");

			// No TeX installed: say so.
			boot.config.tex.command = "verterm-smoke-no-such-tex";
			await api.saveConfig(boot.config);
			await tex.save?.();
			await settle("build without TeX");
			expect(!banner.hidden && banner.textContent!.includes("「verterm-smoke-no-such-tex」が見つかりません"), `a missing TeX shows "${banner.textContent}"`);
			pdf.zoom?.(0);
			return `log read (error in the \\input file at l.3, 3 warnings with lines); %!TEX root built main.tex, PDF opened beside with the editor focused, a warning jumped to line 2, a failed build kept the PDF and showed l.3, the fix reloaded it at the same scroll position, the same warnings stayed closed, a missing TeX is reported`;
		} finally {
			boot.config.tex.command = command;
			await api.saveConfig(boot.config);
			for (const view of opened) layout.closeView(view);
			for (const name of hidden) document.body.classList.remove(name);
		}
	});

	await check("new-task", async () => {
		const button = document.querySelector<HTMLButtonElement>("#btn-new-task")!;
		if (isWindows) {
			expect(button.hidden, "the new task button shows on Windows");
			return "hidden on Windows (the command is for a POSIX shell)";
		}
		const refused = ["", "a b", "a..b", "-a", "/a", "a/", "a.lock", "a~1", "a:b", "a\\b", ".a", "a/.b", "a@{1}"].filter((name) => !branchNameError(name));
		expect(refused.length === 0, `taken as branch names: ${JSON.stringify(refused)}`);
		expect(!branchNameError("feat/issue-12"), "feat/issue-12 was refused");
		const typed = taskCommand({ main: "/r", branch: "a/b", base: "main", exists: false, agent: "claude", prompt: "- fix it's\n\tnow" });
		const wanted = "git -C '/r' worktree add -b 'a/b' '/r-worktrees/a-b' 'main' && cd '/r-worktrees/a-b' && claude -- '- fix it'\\''s now'";
		expect(typed === wanted, `the command is ${typed}`);
		const prepared = taskCommand({ main: "/r", branch: "a", base: "main", exists: false, agent: "claude", prompt: "", include: true, setup: " npm install\n" });
		expect(prepared.endsWith("&& cd '/r-worktrees/a' && ~/.verterm/worktree-copy.sh '/r' && npm install && claude"), `the command with preparation is ${prepared}`);
		const badSetups = ["npm ci;", "npm ci; npm run build", "a || b", "a & b", "npm run dev &", "a &&", "npm ci # note", "# note"].filter((setup) => !setupError(setup));
		expect(badSetups.length === 0 && !setupError("cd a && npm ci 2>&1 | tee a#b && npm run build"), `preparing commands judged wrongly: ${JSON.stringify(badSetups)}`);
		const tree: GitWorktree = { path: "/r-worktrees/a", branch: "a", locked: false, missing: false, changes: 0, ahead: 0, mergedPr: null };
		const beside = { ...tree, path: "/r-worktrees/a-b", branch: "a-b" };
		const inside = { ...tree, path: "/r-worktrees/a/.claude/worktrees/b", branch: "b" };
		const keep = (each: GitWorktree, used = false, others: GitWorktree[] = []) => keepReason(each, used, [each, beside, ...others]);
		expect(keep(tree) === null && keep({ ...tree, ahead: 2 }) === null && keep(tree, false, [{ ...inside, missing: true }]) === null, "a clean worktree on a branch cannot be chosen");
		const kept = [keep(tree, true), keep(tree, false, [inside]), ...[{ locked: true }, { changes: 1 }, { changes: null }, { ahead: null }, { branch: null, ahead: 1 }].map((change) => keep({ ...tree, ...change }))];
		expect(kept.every(Boolean), `worktrees that must stay can be chosen: ${JSON.stringify(kept)}`);
		expect(treeState({ ...tree, mergedPr: 7 }).detail.includes("#7"), "a merged pull request is not named");
		const cleaning = cleanCommand("/r", [tree, { path: "/r b", branch: null }]);
		expect(cleaning === "git -C '/r' worktree remove '/r-worktrees/a' && git -C '/r' branch -d 'a'; git -C '/r' worktree remove '/r b'", `the cleaning command is ${cleaning}`);

		const before = workspaces.current;
		const { root } = await api.smokeTaskRepo();
		let workspace: Workspace | null = null;
		try {
			workspace = workspaces.create(root).workspace;
			const made = `${root.path}-worktrees/smoke-task`;
			button.click();
			const dialog = await until("the dialog", () => document.querySelector<HTMLElement>(".task-dialog"), 5000);
			const field = <T extends HTMLElement>(selector: string) => dialog.querySelector<T>(selector)!;
			const branch = field<HTMLInputElement>(".task-branch");
			const fill = (value: string) => {
				branch.value = value;
				branch.dispatchEvent(new Event("input"));
			};
			// The dialog, its parts, and its buttons stay the size they are, whatever is typed or loaded.
			const sizes = () =>
				[dialog, ...dialog.querySelectorAll<HTMLElement>(".task-issues, .task-prompt, .task-actions, .task-actions > .btn")]
					.map((el) => el.getBoundingClientRect())
					.map((box) => [box.left, box.top, box.width, box.height].map(Math.round).join(" "))
					.join(", ");
			const empty = sizes();
			const same = (when: string) => expect(sizes() === empty, `the dialog moved or changed its size ${when}: ${empty} -> ${sizes()}`);
			fill("bad..name");
			same("with a bad branch name");
			expect(field<HTMLButtonElement>(".task-create").disabled, "a bad branch name can be submitted");
			const agent = field<HTMLSelectElement>(".task-agent");
			agent.value = "none";
			agent.dispatchEvent(new Event("change"));
			fill(`smoke/${"long-".repeat(40)}name`);
			same("with a long branch name");
			fill("smoke/task");
			expect(field(".task-folder").textContent?.includes("repo-worktrees/smoke-task"), `the folder line is "${field(".task-folder").textContent}"`);
			await until("the issue list answered", () => !field(".task-issues").textContent?.includes("読み込み中"), 20_000);
			same("when the issues were there");
			await shot("new-task");
			field<HTMLButtonElement>(".task-create").click();
			expect(!document.querySelector(".task-dialog"), "the dialog stayed open");
			const group = workspace.group;
			expect(group.name === "smoke/task", `the new group is named "${group.name}"`);
			const shell = workspaces.primaryTerminal(group)!;
			await until("the terminal is in the new worktree", () => shell.status?.cwdPath === made, 30_000);
			await until("on the new branch", () => workspace!.root.path === made && workspace!.root.branch === "smoke/task", 30_000);
			await until("the named ignored file in the new folder", async () => (await workspace!.files.tree("")).some((entry) => entry.name === ".env"), 10_000);
			expect(!(await workspace.files.tree("")).some((entry) => entry.name === "kept.txt"), "an ignored file .worktreeinclude does not name was copied");
			// What the quoting gives the shell is what was written.
			const awkward = "a'b\\c $(x) `y` !z";
			shell.send(`printf 'quoted[%s]\\n' ${shellQuote(awkward)}\r`);
			await until("the quoted text unchanged", () => shell.screenText().includes(`quoted[${awkward}]`), TERMINAL_WAIT_MS);

			// Cleaning up: not while a terminal is in it, then gone with its branch.
			const openCleaning = async () => {
				button.click();
				(await until("the task dialog", () => document.querySelector<HTMLElement>(".task-clean"), 5000)).click();
				return until("the list of worktrees", () => document.querySelector<HTMLElement>(".clean-list")?.closest<HTMLElement>(".task-dialog"), 20_000);
			};
			const busy = await openCleaning();
			expect(busy.querySelector<HTMLInputElement>(".clean-row input")!.disabled, "a worktree a terminal is in can be chosen");
			busy.querySelector<HTMLButtonElement>(".task-cancel")!.click();
			shell.send(`cd ${shellQuote(root.path)}\r`);
			await until("the terminal and the workspace left the worktree", () => shell.status?.cwdPath === root.path && workspace!.root.path === root.path, 30_000);
			const cleaningDialog = await openCleaning();
			await shot("clean-worktrees");
			const box = cleaningDialog.querySelector<HTMLInputElement>(".clean-row input")!;
			const remove = cleaningDialog.querySelector<HTMLButtonElement>(".clean-remove")!;
			expect(!box.disabled && remove.disabled, "the worktree cannot be chosen, or can be removed without being chosen");
			box.click();
			remove.click();
			await until("the worktree and its branch gone", async () => {
				const { info } = await workspace!.files.gitWorktrees();
				const { list } = await workspace!.files.gitWorktreeList();
				return list?.trees.length === 0 && !info?.branches.includes("smoke/task");
			}, 30_000);

			// Its folder deleted by hand: git still has it on record, and it can be cleaned up.
			shell.send(`git worktree add -q -b smoke/gone ${shellQuote(made)} && rm -r ${shellQuote(made)}\r`);
			const gone = await until("a worktree without its folder", async () => (await workspace!.files.gitWorktreeList()).list?.trees.find((each) => each.missing && !each.locked), 30_000);
			expect(keepReason(gone, false, [gone]) === null, "a worktree whose folder is gone cannot be chosen");
			shell.send(`${cleanCommand(root.path, [gone])}\r`);
			await until("no record of it left, nor its branch", async () => {
				const { info } = await workspace!.files.gitWorktrees();
				const { list } = await workspace!.files.gitWorktreeList();
				return list?.trees.length === 0 && !info?.branches.includes("smoke/gone");
			}, 30_000);
		} finally {
			document.querySelector<HTMLButtonElement>(".task-cancel")?.click();
			if (workspace) workspaces.close(workspace);
			workspaces.switchTo(before);
			await api.smokeTaskRepo(root.path);
		}
		return "bad names refused; the dialog made a group, whose terminal ran git worktree add and is in the new folder on the new branch with the file .worktreeinclude names; cleaning up refused it while in use, then removed it and its branch";
	});

	await check("child-agents", async () => {
		const quiet = { agent: null, process: null, agentState: null };
		const asks = { agent: "claude", state: "waiting", since: 0 } as const;
		const phases = [phaseOf(quiet, false), phaseOf(quiet, true), phaseOf({ ...quiet, agentState: asks }, true), phaseOf({ ...quiet, agentState: { ...asks, asking: false } }, true)].join(" ");
		expect(phases === "starting ended waiting done", `the phases are ${phases}`);
		if (isWindows) return "phases only on Windows (the commands are for a POSIX shell)";

		const before = workspaces.current;
		const { root } = await api.smokeTaskRepo();
		let workspace: Workspace | null = null;
		try {
			const made = workspaces.create(root);
			workspace = made.workspace;
			const parent = made.terminal;
			await until("the parent in the repository", () => parent.status?.root?.id === root.id, 30_000);
			// Stands in for Claude Code: keeps what it was told, finishes, takes a message, then asks.
			const report = (state: string, transcript = "") => `printf '\\033]7777;verterm-agent;claude;${state};%s\\007' "${transcript}"`;
			const files = workspace.files;
			await files.writeNew("agent.sh", new Blob([[
				`printf '\\033[?2004h'`, report("running"), `printf '%s' "$2" > told.txt`, "sleep 1", report("done", "$VERTERM_SMOKE_TRANSCRIPTS/done.jsonl"),
				"read -r idle", report("waiting", "$VERTERM_SMOKE_TRANSCRIPTS/done.jsonl"),
				"read -r ask", report("waiting", "$VERTERM_SMOKE_TRANSCRIPTS/waiting.jsonl"), "read -r answer", report("done", "$VERTERM_SMOKE_TRANSCRIPTS/done.jsonl"),
				"read -r message", report("running"), `printf '%s' "$message" > message.txt`, "sleep 1", report("waiting"), "sleep 60", "",
			].join("\n")]));
			const told = `- "1" $(echo no) 'x'\n\n日本語の2行目`;
			await files.writeNew("told.md", new Blob([told]));
			const host = { platform: boot.platform, home: boot.home, shell: boot.config.terminal.shell ?? boot.defaultShell };
			const ask = { branch: "smoke/child", base: null, title: "子の作業", prompt: `${root.path}/told.md` };
			const agent = `sh ${shellQuote(`${root.path}/agent.sh`)}`;
			const group = workspace.group;
			parent.focus?.();
			const keyboard = document.activeElement;
			expect(keyboard && parent.el.contains(keyboard), "the parent's terminal did not take the keyboard");
			const child = await workspaces.tasks.start(workspace, parent, host, ask, agent);
			expect(workspace.group === group && workspace.groups.length === 2, "starting a child changed the group on screen, or made no group");
			const terminal = workspaces.primaryTerminal(workspace.groups[1]!)!;
			const row = await until("the child's row under its parent's", () => (rowOf(terminal)?.classList.contains("child") ? rowOf(terminal) : null));
			expect(row!.previousElementSibling === rowOf(parent) && row!.textContent!.includes("子の作業"), "the child's row is not under its parent's, by its title");
			const state = await until("the child's state", () => rowOf(terminal)?.querySelector(".group-row-state")?.textContent);
			expect(/^(実行中|完了|入力待ち|待機中)$/.test(state!), `the child's row says "${state}", not the state alone`);
			const refused = async (what: string, run: () => Promise<unknown>) => expect(await run().then(() => false, () => true), `${what} was not refused`);
			await refused("a second child on the same branch", () => workspaces.tasks.start(workspace!, parent, host, ask, agent));
			await refused("a child of a child", () => workspaces.tasks.start(workspace!, terminal, host, { ...ask, branch: "smoke/other" }, agent));

			// As the parent does it: the command waits, and prints what the child said.
			parent.send("verterm task wait; echo WAITED_$((3+4))\r");
			await until("the parent told of the child", () => parent.output().includes("WAITED_7"), 60_000);
			expect(parent.output().includes("テストはすべて通りました"), `the child's reply is missing: ${JSON.stringify(parent.output().slice(-600))}`);
			// Also once the child's terminal has started, which it does after the command answered.
			expect(document.activeElement === keyboard && workspace.group === group, "starting a child took the keyboard or the screen from the parent");
			await shot("child-agents");
			const read = async (name: string) => (await workspaces.tasks.list(parent.scrollbackId), await fetch(api.forRoot((terminal.status?.root ?? root).id).fileUrl(name)).then((answer) => answer.text()));
			expect((await read("told.txt")) === told, `the child was told ${JSON.stringify(await read("told.txt"))}`);
			expect(terminal.status?.cwdPath === child.folder, `the child is in ${terminal.status?.cwdPath}, not ${child.folder}`);

			// Left idle, Claude Code says "waiting" though it asks nothing: what was told is not told again.
			terminal.send("\r");
			await until("the child idle", () => terminal.status?.agentState?.state === "waiting" && terminal.status.agentState.asking === false, 30_000);
			expect((await workspaces.tasks.take(parent.scrollbackId)).tasks.length === 0, "a child that is done was told again when it went idle");
			// A question of its own, though it was done, is told, and so is being done after it.
			terminal.send("\r");
			await until("the child asking", () => terminal.status?.agentState?.asking, 30_000);
			expect((await workspaces.tasks.take(parent.scrollbackId)).tasks[0]?.phase === "waiting", "a question from a child that was done is not told");
			terminal.send("\r");
			await until("the child told as done again", async () => (await workspaces.tasks.take(parent.scrollbackId)).tasks[0]?.phase === "done", 30_000);

			parent.send("verterm task send smoke/child 'もう一度'; verterm task wait; echo ASKED_$((4+4))\r");
			await until("the parent told of the question", () => parent.output().includes("ASKED_8"), 60_000);
			expect((await read("message.txt")).includes("もう一度"), "the message did not reach the child");
			expect(workspaces.tasks.list(parent.scrollbackId)[0]?.phase === "waiting", "the child that asks is not shown as waiting");
			await refused("a message to a child that asks", () => workspaces.tasks.send(parent.scrollbackId, "smoke/child", "1"));

			workspaces.closeGroup(workspace, workspace.groups[1]!);
			const { tasks, working } = await workspaces.tasks.take(parent.scrollbackId);
			expect(tasks[0]?.phase === "closed" && working === 0 && workspaces.tasks.list(parent.scrollbackId).length === 0, `a closed child is told as ${JSON.stringify(tasks)}`);
		} finally {
			if (workspace) workspaces.close(workspace);
			workspaces.switchTo(before);
			await api.smokeTaskRepo(root.path);
		}
		return "a child started behind the parent, which kept the screen and the keyboard, indented under it, told its instructions unchanged in its own worktree; wait printed its reply; a message reached it, but not while it asked; a second child on the branch and a child of a child refused";
	});

	await check("cleanup", async () => {
		await files.fs({ op: "trash", path: "smoke-dir" }).catch(() => {});
		await files.fs({ op: "trash", path: "smoke-edit.md" }).catch(() => {});
		// Left under this name when the edit check fails between moving it and moving it back.
		await files.fs({ op: "trash", path: "smoke-moved.md" }).catch(() => {});
		await files.fs({ op: "trash", path: "smoke-tex" }).catch(() => {});
		await files.fs({ op: "trash", path: "smoke-crlf.txt" }).catch(() => {});
		await files.fs({ op: "trash", path: "smoke-latin1.txt" }).catch(() => {});
		await files.fs({ op: "trash", path: "smoke-mixed.txt" }).catch(() => {});
		await files.fs({ op: "trash", path: "smoke-slow.txt" }).catch(() => {});
		await files.fs({ op: "trash", path: "smoke-huge.txt" }).catch(() => {});
		const left = (await files.tree("")).map((entry) => entry.name).filter((name) => name.startsWith("smoke-"));
		expect(left.length === 0, `scratch files left behind: ${left.join(", ")}`);
		return "scratch files removed";
	});

	const report: SmokeReport = {
		ok: checks.every((each) => each.ok),
		platform: boot.platform,
		ptyBackend: backend,
		checks,
	};
	await api.smoke(report);
}
