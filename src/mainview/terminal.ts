// Terminal tab: ghostty-web (libghostty's VT core compiled to WebAssembly, with
// a canvas renderer) connected to a PTY in the Bun process over a WebSocket.
//
// NOTE on "libghostty": the native libghostty renderer that cmux embeds is a
// macOS/Metal surface and cannot be hosted inside a webview, nor does it run on
// Windows. ghostty-web uses the same Ghostty terminal-emulation core, so escape
// sequence handling matches Ghostty, but drawing is done on a 2D canvas.

import { Ghostty, Terminal } from "ghostty-web";
import { hexChannels, isHexColor } from "../shared/color";
import { MAX_SCROLLBACK_LINES, agentSession, resumeCommand, type ClientBootstrap, type TerminalClientMessage, type TerminalServerMessage, type TerminalStatus } from "../shared/config";
import { type AgentScreen, boxText, readAgentScreen, screenLines } from "./agent-screen";
import { api, type RootApi } from "./api";
import { createConversationView } from "./conversation";
import { bannerParts, h, iconButton } from "./dom";
import { terminalKey } from "./keys";
import { icons } from "./icons";
import type { TabView } from "./layout";
import { centreWideGlyphs } from "./terminal-glyphs";
import { afterComposition, attachTerminalInput, type CompositionEnding, type TerminalInput } from "./terminal-input";
import { attachMouseButtonReporting, attachMouseWheelReporting } from "./terminal-mouse";
import { registerPathLinks } from "./terminal-links";
import { driveRendering, type RenderDriver } from "./terminal-render";
import { createTerminalFind, type TerminalFind } from "./terminal-search";
import { readNormalScreen, restoredScrollback } from "./terminal-scrollback";
import { overlayIsOpen } from "./overlay";
import { debounce, throttle } from "./settle";
import { onTextScale, textScale } from "./zoom";

let measureCanvas: CanvasRenderingContext2D | null = null;

/**
 * Estimate initial cols/rows before creating ghostty-web's Terminal, matching
 * its own font metric formula so the canvas opens at the target size instead of
 * flashing 80x24 first.
 */
function estimateGrid(host: HTMLElement, fontFamily: string, fontSize: number): { cols: number; rows: number } | null {
	if (host.clientWidth <= 0 || host.clientHeight <= 0) return null;
	measureCanvas ??= document.createElement("canvas").getContext("2d");
	if (!measureCanvas) return null;
	measureCanvas.font = `${fontSize}px ${fontFamily}`;
	const m = measureCanvas.measureText("M");
	const charWidth = Math.ceil(m.width);
	const ascent = m.actualBoundingBoxAscent || fontSize * 0.8;
	const descent = m.actualBoundingBoxDescent || fontSize * 0.2;
	const charHeight = Math.ceil(ascent + descent) + 2;
	if (charWidth <= 0 || charHeight <= 0) return null;
	return {
		cols: Math.max(2, Math.floor(host.clientWidth / charWidth)),
		rows: Math.max(1, Math.floor(host.clientHeight / charHeight)),
	};
}

/** How often a terminal with new output keeps its text (session.restoreScrollback). */
const SCROLLBACK_SAVE_MS = 5000;
/** While a size keeps changing, the grid is refitted at most this often. */
const REFIT_MS = 50;
/** The PTY is told the new size once it has not changed for this long. */
export const PTY_RESIZE_MS = 100;
/** While Claude Code works or asks, its screen is looked at this often at most, after new output (see agent-screen.ts). */
const LOOK_MS = 250;
/** Batch incoming WebSocket bursts into one WASM write per frame (timers, not rAF: see settle.ts). */
const OUTPUT_BATCH_MS = 16;
/** Flush batched WebSocket output immediately once this many bytes accumulate in one window. */
const OUTPUT_BATCH_MAX_BYTES = 256 * 1024;
/**
 * ghostty-web's `scrollback` is not a line count but a size in bytes (Ghostty's
 * scrollback-limit): the default 10000 kept only about 1100 lines at 80
 * columns. A kept line takes about 13 bytes per column with large sizes and
 * up to 20 with small ones, which are kept in whole pages (measured with
 * ghostty-web 0.4.0: at 200 columns, 14 bytes kept 766 of 1000 lines, 18 kept
 * 1240). So the setting's lines become 18 bytes per column, 200 columns wide:
 * narrower terminals keep more lines than asked, none up to 200 columns keeps
 * fewer. Capped at 256 MiB per terminal (about 74,000 lines at 200 columns),
 * so a huge setting cannot exhaust the WebView's memory. (Unrelated to
 * MAX_SCROLLBACK_LINES, which caps the text kept across restarts.)
 */
const SCROLLBACK_BYTES_PER_LINE = 200 * 18;
const SCROLLBACK_MAX_BYTES = 256 * 1024 * 1024;
const scrollbackBytes = (lines: number) => Math.min(Math.max(0, Math.round(lines)) * SCROLLBACK_BYTES_PER_LINE, SCROLLBACK_MAX_BYTES);

/** Terminals alive in this window, by their scrollback id. */
const liveTerminals = new Map<string, TerminalTab>();
/** Agent sessions a restored tab has offered or resumed in this run: a layout opened twice offers each once. */
const claimedResumes = new Set<string>();
/** The agents' names, as the resume bar shows them. */
const RESUME_NAMES = { claude: "Claude Code", codex: "Codex" } as const;
// Once more as the window closes (best effort: a body over 64 KB cannot outlive the page).
window.addEventListener("pagehide", () => {
	for (const terminal of liveTerminals.values()) void terminal.saveScrollback(true);
});
const newScrollbackId = () => crypto.randomUUID().replaceAll("-", "");

export interface TerminalTab extends TabView {
	/** Everything the shell has printed so far (bounded); kept only in smoke runs, for the checks. */
	output(): string;
	send(text: string): void;
	/** Whether the shell is still connected (typed text reaches it); false once it has ended or the connection broke. */
	connected(): boolean;
	/** Type text as a paste: bracketed when the program asked for it, so its line breaks do not submit it. */
	paste(text: string): void;
	/** Put text into the conversation's box, if the tab shows its conversation; false: it shows the terminal. */
	compose(text: string): boolean;
	/** Whether the program asked for bracketed paste: without it, pasted line breaks submit. */
	bracketedPaste(): boolean;
	/** The text currently on screen, one line per row. */
	screenText(): string;
	/** What Claude Code shows at the bottom of the screen now: its box, or a question. */
	agentScreen(): AgentScreen;
	/** ghostty-web's hidden input element (IME target). */
	inputElement(): HTMLTextAreaElement | null;
	/** The compositions that ended without the user ending them, the last 20 (for tests; see CompositionEnding). */
	compositionEndings(): CompositionEnding[];
	/** Active renderer metrics used by the terminal-input smoke check. */
	fontMetrics(): { fontFamily: string; fontSize: number; charWidth: number; charHeight: number } | null;
	/** How many lines the view is scrolled back from the bottom, and scrolling it back (for tests). */
	viewportY(): number;
	scrollBack(lines: number): void;
	/**
	 * Which of our patches into ghostty-web's private fields took effect (for
	 * tests): the on-demand drawing, re-theming a running terminal, the copy
	 * correction. Each silently falls back to the library's behaviour otherwise.
	 */
	hooked(): { render: boolean; readsOnce: boolean; recolor: boolean; copy: boolean; cursorBlink: boolean; wideGlyphs: boolean };
	/** Frames drawn and screen reads made by the renderer so far (for tests; see terminal-render.ts). */
	renderStats(): { frames: number; reads: number } | null;
	/** Have the server treat this terminal's socket as full (as if the view stopped reading) with at most `limit` bytes kept, or go back to normal (smoke runs only). */
	holdOutput(hold: boolean, limit?: number): void;
	/** The sizes in bytes the server reported as dropped so far (for tests). */
	droppedReports(): number[];
	/** The statuses the server sent so far, the last 200 (smoke runs only). */
	statusReports(): TerminalStatus[];
	/** The grid size, and how many times the grid and the PTY were resized (for tests). */
	resizeStats(): { cols: number; rows: number; grid: number; pty: number; gridTimes: number[]; ptyTimes: number[] };
	/** The selection colours the renderer draws with now (for tests: they must follow a theme switch). */
	selectionColors(): { background: string; foreground: string } | null;
	whenReady: Promise<string>;
	/**
	 * Start the shell now, even while the tab is not on screen (a terminal otherwise
	 * starts when it is first shown). For the `verterm` command, which types into
	 * panes of workspaces in the background. The grid takes its size when shown.
	 */
	startNow(): void;
	/** Find in the screen and scrollback (⌘F). */
	finder: TerminalFind;
	/** Latest working directory / process / ports reported by the server. */
	status: TerminalStatus | null;
	/** Random id the tab's text is kept under (session.restoreScrollback). */
	readonly scrollbackId: string;
	/** The command the folder's own layout runs in this tab, if any (kept so the layout can be saved again). */
	readonly startCommand: string | null;
	/** Keep the text now, if the option is on. Resolves to whether it was saved. */
	saveScrollback(keepalive?: boolean): Promise<boolean>;
	/** The normal screen's text as it would be saved (for tests); null while the alternate screen is shown. */
	historyText(): string | null;
}

export interface TerminalHooks {
	onBell(view: TabView): void;
	/** The program in the terminal asked for attention (OSC 9 / 777 / 99). */
	onNotify(view: TabView, title: string, body: string): void;
	onStatus(view: TabView, status: TerminalStatus): void;
	/** The shell ended (the user typed `exit`, or it crashed). */
	onExit(view: TabView, code: number | null): void;
	/**
	 * Is this text from the terminal a file of the workspace? Resolves to its
	 * root-relative path, or null. Used to make paths clickable.
	 */
	resolvePath(view: TabView, text: string): Promise<string | null>;
	/** A path was Cmd/Ctrl-clicked. */
	onOpenPath(view: TabView, path: string, line?: number, column?: number): void;
}

const ANSI_NAMES = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white", "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite"] as const;

/** ghostty-web's private scroll position: lines scrolled back from the bottom. */
interface Viewport {
	viewportY: number;
	targetViewportY?: number;
	scrollToBottom(): void;
}

/**
 * Write the program's output without moving the view of someone reading
 * further up (#68). ghostty-web 0.4.0 scrolls to the bottom on every write;
 * Ghostty does not by default (scroll-to-bottom = keystroke, no-output), so
 * with Claude Code's spinner printing all the time the scrollback could not
 * be read. Input still brings the view down (see `typeIn`).
 *
 * The view moves up by the lines the write pushed into the scrollback, so
 * the same lines stay in view. Once the scrollback is full, old lines drop
 * off as new ones come and the view drifts with them.
 */
export function writeKeepingView(term: Terminal, data: Uint8Array) {
	const view = term as unknown as Viewport;
	const back = view.viewportY;
	if (!back || typeof view.scrollToBottom !== "function" || Object.hasOwn(view, "scrollToBottom")) {
		term.write(data);
		return;
	}
	const before = term.getScrollbackLength();
	view.scrollToBottom = () => {};
	try {
		term.write(data);
	} finally {
		delete (view as { scrollToBottom?: unknown }).scrollToBottom;
	}
	const length = term.getScrollbackLength();
	// The alternate screen (a full-screen program) has no scrollback: the clamp brings the view to 0.
	const kept = Math.max(0, Math.min(length, back + Math.max(0, length - before)));
	if (kept === back) return;
	view.viewportY = kept;
	// A scroll animation in progress would otherwise carry on from the old position.
	if (view.targetViewportY !== undefined) view.targetViewportY = kept;
}

export function createTerminalTab(
	boot: ClientBootstrap,
	files: RootApi,
	title: string,
	hooks: TerminalHooks,
	/** Directory to start in (a restored tab); default is the workspace folder. */
	startDirectory: string | null = null,
	/** Id the restored tab's text was kept under in the previous run, if any. */
	savedId: string | null = null,
	/** The agent conversation that ran in the restored tab when the previous run ended (session.resumeAgents). */
	savedResume: unknown = null,
	/** The command the folder's own layout runs in this tab (run by the workspace, once allowed). */
	startCommand: string | null = null,
): TerminalTab {
	const { theme, terminal: options } = boot.config;
	const host = h("div.terminal-host");
	const el = h("div.terminal-view", null, host);

	let term: Terminal | null = null;
	let input: TerminalInput | null = null;
	const compositionEndings: CompositionEnding[] = [];
	let renderer: RenderDriver | null = null;
	let socket: WebSocket | null = null;
	let started = false;
	let disposed = false;
	let stopZoom = () => {};
	let stopMouseWheel = () => {};
	let exited = false;
	/** The server said the shell has exited ("ended"), possibly before its last output and "exit" arrive. */
	let ended = false;
	let paneFocused = false;
	let log = "";
	/** Bumped whenever the buffer may have changed (output, clear): find results go stale. */
	let written = 0;
	const droppedReports: number[] = [];
	const statusReports: TerminalStatus[] = [];
	// The tab keeps the id it was saved under, so its text stays its own. A
	// second copy of the same saved tab (a layout opened twice) shows the same
	// text but keeps its own under a new id.
	const validSaved = savedId && /^[0-9a-f]{32}$/.test(savedId) ? savedId : null;
	const scrollbackId = validSaved && !liveTerminals.has(validSaved) ? validSaved : newScrollbackId();
	const scrollbackOn = () => boot.config.session.restore && boot.config.session.restoreScrollback;
	// The agent conversation to offer again: until it is resumed or dismissed, it is
	// saved with the tab, so a restart before then offers it again.
	const resumeMode = boot.config.session.resumeAgents;
	let pendingResume = boot.config.session.restore && resumeMode !== "off" ? agentSession(savedResume) : null;
	if (pendingResume && claimedResumes.has(pendingResume.id)) pendingResume = null;
	if (pendingResume) claimedResumes.add(pendingResume.id);
	let resumeBar: HTMLElement | null = null;
	const dropResume = () => {
		pendingResume = null;
		resumeBar?.remove();
		resumeBar = null;
	};
	const resume = () => {
		if (!pendingResume || exited) return;
		send({ type: "input", data: `${resumeCommand(pendingResume)}\r` });
		if (pendingResume.agent === "claude") send({ type: "resuming", id: pendingResume.id });
		dropResume();
		view.focus?.();
	};
	/** Output arrived since the text was last kept. */
	let unsavedOutput = false;
	let saveTimer: ReturnType<typeof setInterval> | null = null;
	// Batch incoming binary PTY chunks so rapid output bursts become a single
	// WASM write per frame instead of flooding the WebView main thread. Uses
	// timers rather than requestAnimationFrame because macOS stops producing
	// animation frames while the window is covered (see settle.ts).
	let pendingChunks: Uint8Array[] = [];
	let pendingBytes = 0;
	let lastFlushAt = -Infinity;
	let flushTimeout: ReturnType<typeof setTimeout> | null = null;
	const cancelScheduledFlush = () => {
		if (flushTimeout !== null) {
			clearTimeout(flushTimeout);
			flushTimeout = null;
		}
	};
	const flushOutput = () => {
		cancelScheduledFlush();
		if (pendingChunks.length === 0) return;
		let bytes: Uint8Array;
		if (pendingChunks.length === 1) {
			bytes = pendingChunks[0]!;
		} else {
			bytes = new Uint8Array(pendingBytes);
			let offset = 0;
			for (const chunk of pendingChunks) {
				bytes.set(chunk, offset);
				offset += chunk.length;
			}
		}
		pendingChunks = [];
		pendingBytes = 0;
		lastFlushAt = performance.now();
		// Tell the server these bytes are being written: it sends more output only as
		// these come back, so what it still holds can be dropped on Ctrl+C instead of
		// queueing up here. Before the write, so one that throws does not stall the terminal.
		send({ type: "ack", bytes: bytes.length });
		if (term && !disposed) {
			// ghostty-web answers the program's queries (cursor position, status)
			// through onData while it writes: those answers are not typing.
			answering = true;
			try {
				writeKeepingView(term, bytes);
			} finally {
				answering = false;
			}
		}
		written++;
		renderer?.poke();
		if (watched() || conversation.waitsForBox()) look();
		unsavedOutput = true;
		// Only the smoke checks read it: building the string for every chunk cost time while output streamed.
		if (boot.smoke) log = (log + decoder.decode(bytes, { stream: true })).slice(-20_000);
	};
	const scheduleFlush = () => {
		if (flushTimeout !== null || disposed) return;
		const wait = lastFlushAt + OUTPUT_BATCH_MS - performance.now();
		if (wait <= 0) flushOutput();
		else flushTimeout = setTimeout(flushOutput, wait);
	};
	const decoder = new TextDecoder();
	let resolveReady!: (backend: string) => void;
	let rejectReady!: (error: Error) => void;
	const whenReady = new Promise<string>((resolve, reject) => {
		resolveReady = resolve;
		rejectReady = reject;
	});
	whenReady.catch(() => {});

	/** Whether the shell has said "ready". Until then keys wait in `early`; the size is told in the "ready" case. */
	let shellReady = false;
	const early: TerminalClientMessage[] = [];
	/** The size the shell was started with. */
	let spawnedCols = 0;
	let spawnedRows = 0;
	const send = (message: TerminalClientMessage) => {
		if (!shellReady && message.type === "input") early.push(message);
		else if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
	};
	/** The status as the server sent it; what the tab shows (view.status) may correct the agent's state from its screen. */
	let reported: TerminalStatus | null = null;
	/** The question seen on Claude Code's screen: since when, and whether it has gone since (null: none in this state). */
	let question: { since: number; answered: number; halfTyped: boolean } | null = null;
	/** Claude Code works or asks: when its screen can say more than its last report. */
	const watched = () => {
		const state = reported?.agentState;
		return state?.agent === "claude" && (state.state === "running" || (state.state === "waiting" && state.asking !== false));
	};
	const agentScreen = (): AgentScreen => (term && !disposed ? readAgentScreen(screenLines(term)) : null);
	const look = throttle(() => {
		if (conversation.waitsForBox()) conversation.lookAgain();
		if (!watched()) return;
		const seen = agentScreen();
		const before = question;
		if (seen === "question") {
			if (!question || question.answered) question = { since: Date.now(), answered: 0, halfTyped };
		} else if (seen === "box" && question && !question.answered) {
			question = { ...question, answered: Date.now() };
			halfTyped = question.halfTyped && !!boxText(screenLines(term!))?.trim(); // the answer was a number without Enter; what was in the box before it is there again
		}
		if (question !== before) takeStatus();
	}, LOOK_MS);
	/** Put the agent's state, corrected from its screen, where everything reads it. */
	const takeStatus = () => {
		if (!reported) return;
		const state = reported.agentState;
		// Answered, and at work again by its own report: a "waiting" that comes now is about another question.
		if (!watched() || (question?.answered && state?.state === "running" && state.since > question.answered)) question = null;
		let corrected = state;
		if (state && question && !question.answered) {
			// Asked: from when it was seen, so that the report that comes later is the same question, not another.
			corrected = state.state === "waiting" ? { ...state, since: question.since } : { agent: state.agent, state: "waiting", since: question.since, asking: true };
		} else if (state?.state === "waiting" && question?.answered) {
			corrected = { agent: state.agent, state: "running", since: question.answered };
		}
		const status = corrected === state ? reported : { ...reported, agentState: corrected };
		view.status = status;
		conversation.update(status);
		hooks.onStatus(view, status);
	};
	/** Something was typed that no Enter has sent yet, or a conversion is open (see ConversationHost.quiet). */
	let halfTyped = false;
	let converting = false;
	/** Input for the program (typed, pasted, sent): like Ghostty, it brings the view back to the bottom. */
	const typeIn = (data: string) => {
		// ESC CR is Shift+Enter: a new line in what is being written.
		halfTyped = !/(^|[^\x1b])\r$|\x03$/.test(data) && (halfTyped || /[^\x00-\x1f\x7f]/.test(data.replace(/\x1b\[[\d;?]*[A-Za-z~]/g, "")));
		flushOutput();
		term?.scrollToBottom();
		send({ type: "input", data });
	};
	/** True while output is being written: what onData gives then are the terminal's own answers. */
	let answering = false;

	/** Fit the grid to the host; true when that changed its size. */
	const refit = (): boolean => {
		if (!term || disposed || host.offsetWidth === 0 || host.offsetHeight === 0) return false;
		// Sized here rather than with ghostty-web's FitAddon, which
		//   - drops any call made within 50 ms of the previous resize, so a pane
		//     that settled in two steps kept a stale, narrow grid, and
		//   - sets 15 px aside for a scrollbar the terminal draws inside its own
		//     canvas, which left a wide empty strip on the right of narrow panes.
		const cellWidth = term.renderer?.charWidth ?? 0;
		const cellHeight = term.renderer?.charHeight ?? 0;
		if (cellWidth <= 0 || cellHeight <= 0) return false; // not measurable yet; the ResizeObserver will retry
		const cols = Math.max(2, Math.floor(host.clientWidth / cellWidth));
		const rows = Math.max(1, Math.floor(host.clientHeight / cellHeight));
		if (cols === term.cols && rows === term.rows) return false;
		term.resize(cols, rows);
		return true;
	};

	// The observer fires every frame while a window edge or a pane divider is
	// dragged, and each resize reflows the whole scrollback (tens of ms with a
	// long one). So it refits at once on the first change, then at most once
	// per REFIT_MS; the last size is always applied (see settle.ts for why
	// this uses timers and not requestAnimationFrame). Direct refit() calls
	// (shown again, zoom, settings) still run straight away.
	const observedRefit = throttle(refit, REFIT_MS);
	const observer = new ResizeObserver(() => {
		// While dragging a pane or column divider inside the window, defer heavy
		// WASM scrollback reflow and Retina GPU IOSurface canvas reallocations
		// until mouseup (verterm-resize-end) so dragging stays smooth and cannot
		// stall WebKit's GPU IPC queue.
		if (document.body.classList.contains("resizing")) return;
		observedRefit();
	});
	const onResizeEnd = () => {
		observedRefit.cancel();
		if (refit()) {
			sendSize.flush();
			if (!renderer?.resizeHooked) renderer?.redraw();
		}
	};
	// The PTY hears the size once it has settled: a full-screen program
	// (Claude Code, vim) redraws on every SIGWINCH, and the in-between sizes of
	// a drag only made it flicker.
	let gridResizes = 0;
	// When the last grid resizes happened (the times the PTY timer was
	// restarted), for the smoke check to tell a pause in a drag from a burst.
	const gridTimes: number[] = [];
	let ptyResizes = 0;
	const ptyTimes: number[] = [];
	let sentCols = 0;
	let sentRows = 0;
	const sendSize = debounce(() => {
		// Before "ready", the "ready" case tells the shell the size it should have.
		if (!term || !shellReady || socket?.readyState !== WebSocket.OPEN) return;
		if (term.cols === sentCols && term.rows === sentRows) return;
		sentCols = term.cols;
		sentRows = term.rows;
		ptyResizes++;
		ptyTimes.push(performance.now());
		if (ptyTimes.length > 64) ptyTimes.shift();
		send({ type: "resize", cols: term.cols, rows: term.rows });
	}, PTY_RESIZE_MS);

	// Everything comes from the theme: default colours, cursor, the 16 ANSI colours.
	const colors = () => ({
		background: theme.background,
		foreground: options.foreground ?? theme.text,
		cursor: theme.accent,
		cursorAccent: theme.background,
		// A neutral grey, not the accent: a large green block was hard on the eyes.
		// The text keeps its colour (ghostty-web's default draws it dark).
		selectionBackground: isHexColor(options.foreground ?? theme.text) ? `${options.foreground ?? theme.text}40` : "rgba(128, 128, 128, 0.35)", // style-ok: a canvas colour, when the text's cannot be made translucent
		selectionForeground: options.foreground ?? theme.text,
		...Object.fromEntries(ANSI_NAMES.map((name, index) => [name, theme.ansi[index] ?? "#808080"])), // style-ok: a theme edited by hand may name fewer
	});

	// ghostty-web fixes the default colours and the 16 ANSI colours inside the
	// WASM terminal when it is created, and hands the renderer resolved RGB
	// values. To re-theme a running terminal, the renderer's RGB -> CSS step
	// maps each of the colours it was created with to today's. (A true-colour
	// value that happens to equal one of those is mapped too.)
	let created: Record<string, string> | null = null;
	let glyphsCentred = false;
	const rgbKey = (hex: string) => hexChannels(hex).join(",");
	const recolor = () => {
		const painter = term?.renderer as unknown as { rgbToCSS?: (r: number, g: number, b: number) => string; original?: (r: number, g: number, b: number) => string } | undefined;
		if (!painter?.rgbToCSS || !created) return;
		const original = (painter.original ??= painter.rgbToCSS.bind(painter));
		const now = colors() as Record<string, string>;
		const map = new Map<string, string>();
		// The default background and text matter most: where a theme uses the
		// same colour for them and an ANSI colour, they win (set last).
		const order = Object.entries(created).sort(([a], [b]) => Number(a === "background" || a === "foreground") - Number(b === "background" || b === "foreground"));
		for (const [name, was] of order) {
			if (name !== "selectionBackground" && name !== "selectionForeground" && isHexColor(was) && now[name] && now[name]!.toLowerCase() !== was.toLowerCase()) map.set(rgbKey(was), now[name]!);
		}
		painter.rgbToCSS = map.size === 0 ? original : (r, g, b) => map.get(`${r},${g},${b}`) ?? original(r, g, b);
	};

	const start = async () => {
		// Give each terminal its own WASM instance (~2 ms) instead of sharing the
		// global singleton: ghostty-web 0.4.0 recycles unzeroed pages across freed
		// terminals (leaking stale/garbage characters on open and widen-resize),
		// and a per-tab WebAssembly.Memory is actually reclaimed when the tab closes.
		const ghostty = await Ghostty.load();
		if (disposed) return;
		const fontSize = Math.round(options.fontSize * textScale());
		const initial = estimateGrid(host, options.fontFamily, fontSize);
		term = new Terminal({
			ghostty,
			...(initial ? { cols: initial.cols, rows: initial.rows } : {}),
			fontFamily: options.fontFamily,
			fontSize,
			scrollback: scrollbackBytes(options.scrollback),
			cursorBlink: false,
			theme: colors(),
		});
		created = colors() as Record<string, string>;
		// Hide the host while ghostty-web opens, installs patches and refits so
		// neither an unpatched 80x24 frame nor transient DOM state can flash.
		host.style.visibility = "hidden";
		try {
			// ghostty-web takes the keyboard as it opens, and again a moment later. The end of start() gives it to
			// this terminal when its pane has it: not otherwise, and not from an overlay opened meanwhile.
			term.focus = () => {};
			try {
				term.open(host);
			} finally {
				delete (term as { focus?: unknown }).focus;
			}
			// ghostty-web 0.4.0 recycles unzeroed WASM allocator pages from previously
			// disposed terminals; wipe the screen and scrollback so stale text never
			// flashes or leaks into a newly opened or split pane.
			term.write("\x1b[2J\x1b[3J\x1b[H");
			glyphsCentred = centreWideGlyphs(term);
			input = attachTerminalInput(term, host, () => ({ background: theme.background, text: options.foreground ?? theme.text, accent: theme.accent }), boot.platform === "darwin", (ending) => {
				compositionEndings.push(ending);
				if (compositionEndings.length > 20) compositionEndings.shift();
				// Into verterm.log, to find what ends a composition left alone (#89).
				api.reportComposition(ending).catch(() => {});
			});
			input.setCursorBlink(options.cursorBlink);
			input.setFocused(paneFocused);
			// Shift+Enter starts a new line instead of submitting (Claude Code and
			// other agent prompts). ghostty-web sends it as a plain CR; send ESC CR,
			// the bytes Claude Code's /terminal-setup configures in other terminals.
			// zsh inserts a newline for it as well.
			// Keys ghostty-web gets wrong (Shift+Enter, Shift+Tab, Option, ...): see keys.ts.
			term.attachCustomKeyEventHandler((event) => {
				const sequence = terminalKey(event, {
					isMac: boot.platform === "darwin",
					isWindows: boot.platform === "win32",
					optionAsAlt: options.optionAsAlt,
				});
				if (sequence === null) return false;
				// ghostty-web 0.4.0 cancels the key too when this returns true; done here
				// as well, so neither the WebView's focus move (Tab) nor its text input
				// (Option's character) also happens if that changes.
				event.preventDefault();
				typeIn(sequence);
				return true;
			});
			const stopWheel = attachMouseWheelReporting(term, host, (data) => send({ type: "input", data }));
			const stopButtons = attachMouseButtonReporting(term, host, (data) => send({ type: "input", data }), () => input?.focus());
			stopMouseWheel = () => {
				stopWheel();
				stopButtons();
			};
			renderer = driveRendering(term, host);
			refit();
			observer.observe(host);
			window.addEventListener("verterm-resize-end", onResizeEnd);
		} finally {
			host.style.visibility = "";
		}

		registerPathLinks(term, {
			resolve: (text) => hooks.resolvePath(view, text),
			open: (path, line, column) => hooks.onOpenPath(view, path, line, column),
		});

		// Text kept from the previous run goes in before anything the new shell prints.
		if (validSaved && scrollbackOn()) {
			const saved = await api.scrollback(validSaved).catch(() => null);
			if (disposed) return;
			if (saved?.text) {
				term.write(restoredScrollback(saved.text, saved.savedAt));
				// Windows: ConPTY repaints the whole screen as the shell starts, which
				// wiped the restored lines still on it (seen on CI). Scroll them all
				// into the scrollback first; the prompt then starts on an empty screen.
				if (boot.platform === "win32") term.write("\r\n".repeat(term.rows));
				renderer?.poke();
			}
		}
		saveTimer = setInterval(() => {
			if (unsavedOutput) void view.saveScrollback();
		}, SCROLLBACK_SAVE_MS);

		sentCols = spawnedCols = term.cols;
		sentRows = spawnedRows = term.rows;
		socket = files.ptySocket(sentCols, sentRows, startDirectory, scrollbackId);
		socket.addEventListener("message", (event) => {
			if (typeof event.data === "string") {
				const message = JSON.parse(event.data) as TerminalServerMessage;
				switch (message.type) {
					case "status":
						reported = message.status;
						// Straight after a report, what is on screen may still be from before it: the next output settles it.
						if (watched()) look();
						takeStatus();
						// An agent reports a conversation here (the one offered, resumed by hand, or another): nothing left to offer.
						if (message.status.agentSession && pendingResume) dropResume();
						if (boot.smoke) {
							statusReports.push(message.status);
							if (statusReports.length > 200) statusReports.shift();
						}
						break;
					case "notify":
						hooks.onNotify(view, message.title, message.body);
						break;
					case "ready":
						shellReady = true;
						resolveReady(message.backend);
						// Keys typed while the shell was starting go after the commands that start with it
						// (resuming the agent just below; a folder's command and `split --cmd` in whenReady's
						// callbacks, queued by resolveReady above), and still within this task, before
						// any key typed from now on.
						queueMicrotask(() => {
							for (const queued of early.splice(0)) send(queued);
						});
						if (pendingResume && resumeMode === "auto") resume();
						else if (pendingResume && !resumeBar) {
							const session = pendingResume;
							const close = iconButton(icons.close, "再開しない", () => {
								dropResume();
								input?.focus();
							}, { attrs: { "aria-label": "再開しない" } });
							const [text, ...actions] = bannerParts(`前回の ${RESUME_NAMES[session.agent]} の会話`, [["再開する", resume]]);
							// The command shows on the message only, not on the buttons next to it.
							text!.title = resumeCommand(session);
							resumeBar = h("div.banner.terminal-resume", { role: "group", "aria-label": "前回の会話の再開" }, text, ...actions, close);
							el.append(resumeBar);
						}
						// Only tell the PTY if the grid actually resized while the shell was starting (from the size
						// it was started with): an unnecessary SIGWINCH on startup makes zsh redraw/garble its initial prompt.
						sendSize.cancel();
						if (term && (term.cols !== spawnedCols || term.rows !== spawnedRows)) {
							sentCols = term.cols;
							sentRows = term.rows;
							send({ type: "resize", cols: term.cols, rows: term.rows });
						}
						break;
					case "ended":
						ended = true;
						break;
					case "exit":
						flushOutput();
						exited = true;
						dropResume();
						// The server leaves the closing to this side, once everything before "exit" has been taken.
						socket?.close();
						afterComposition(() => hooks.onExit(view, message.code));
						break;
					case "dropped": {
						// The server dropped output this view did not read in time (#83): say where the gap is.
						flushOutput();
						droppedReports.push(message.bytes);
						const size = message.bytes >= 1024 * 1024 ? `${(message.bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(message.bytes / 1024))} KB`;
						const notice = `\r\n\x1b[33m[verTerm] 表示が追いつかず、出力のうち ${size} を捨てました。\x1b[0m\r\n`;
						term?.write(notice);
						written++;
						renderer?.poke();
						if (boot.smoke) log = (log + notice).slice(-20_000);
						break;
					}
					case "error":
						flushOutput();
						term?.write(`\r\n\x1b[31m[verTerm] ターミナルを起動できません: ${message.message}\x1b[0m\r\n`);
						rejectReady(new Error(message.message));
						break;
				}
				return;
			}
			const bytes = new Uint8Array(event.data as ArrayBuffer);
			pendingChunks.push(bytes);
			pendingBytes += bytes.length;
			if (pendingBytes >= OUTPUT_BATCH_MAX_BYTES) flushOutput();
			else scheduleFlush();
		});
		socket.addEventListener("error", () => rejectReady(new Error("websocket error")));
		socket.addEventListener("close", () => {
			flushOutput();
			rejectReady(new Error("websocket closed before ready"));
			// Not a normal `exit` (that closes the tab): the backend went away.
			if (!exited && !disposed) {
				term?.write("\r\n\x1b[33m[verTerm] シェルとの接続が切れました。新しいタブを開いてください。\x1b[0m\r\n");
				renderer?.poke();
			}
		});

		term.onData((data) => (answering ? send({ type: "input", data }) : typeIn(data)));
		term.onResize(() => {
			written++; // the lines may be reflowed: find results are stale
			gridResizes++;
			gridTimes.push(performance.now());
			if (gridTimes.length > 64) gridTimes.shift();
			sendSize();
		});
		// The title a program sets (OSC 0 / 2) is not used: the tab is named after the shell's folder
		// (WorkspaceManager.onTerminalStatus). Both used to be shown, whichever came last: each status
		// report put the folder back over the program's title, the tab's and its group's name flipped
		// between the two, and the tab strip was rebuilt every time.
		term.onBell(() => hooks.onBell(view));
		stopZoom = onTextScale((scale) => {
			if (!term) return;
			term.options.fontSize = Math.round(options.fontSize * scale);
			refit();
			renderer?.poke();
		});
		if (paneFocused) view.focus?.();
	};

	const finder = createTerminalFind(
		el,
		() => term,
		() => written,
		() => renderer?.redraw(),
		{ onClose: (quietly) => quietly || input?.focus() },
	);

	el.addEventListener("compositionstart", () => (converting = true));
	el.addEventListener("compositionend", () => (converting = false));

	// The agent's conversation, laid over the terminal while chosen; the terminal runs on underneath.
	const conversation = createConversationView({
		host: el,
		pane: scrollbackId,
		paste: (text) => term?.paste(text),
		send: (data) => typeIn(data),
		screenText: () => view.screenText(),
		agentScreen: () => {
			flushOutput();
			return agentScreen();
		},
		agentBox: () => {
			flushOutput();
			return term && !disposed ? boxText(screenLines(term)) : null;
		},
		connected: () => !ended && socket?.readyState === WebSocket.OPEN,
		auto: () => boot.config.conversation.auto,
		quiet: () => !halfTyped && !converting,
		cover(covered) {
			// Out of reach of Tab and of the find bar's closing: what is typed must not go in unseen.
			// Quietly: the view may come by itself, while the keyboard is in another place.
			if (covered) finder.close(true);
			host.inert = covered;
		},
		focused: () => paneFocused,
		focusTerminal: () => input?.focus(),
		openFile: async (file, line, column) => {
			const path = await hooks.resolvePath(view, file);
			if (path) hooks.onOpenPath(view, path, line, column);
			return path !== null;
		},
	});

	const view: TerminalTab = {
		kind: "terminal",
		title,
		icon: icons.terminal,
		el,
		whenReady,
		finder,
		find: () => (conversation.visible() ? conversation.find() : finder.open()),
		toggleConversation: () => conversation.toggle(),
		compose: (text) => conversation.compose(text),
		status: null,
		state: () => {
			if (exited) return null;
			const resume = view.status?.agentSession ?? pendingResume;
			return { kind: "terminal", cwd: view.status?.cwdPath ?? startDirectory, id: scrollbackId, ...(resume ? { resume } : {}) };
		},
		scrollbackId,
		startCommand,
		async saveScrollback(keepalive = false) {
			flushOutput();
			if (!term || exited || disposed || !scrollbackOn()) return false;
			const text = readNormalScreen(term, Math.min(MAX_SCROLLBACK_LINES, boot.config.session.scrollbackLines));
			// The alternate screen is up: keep what was saved and try again later.
			if (text === null) return false;
			unsavedOutput = false;
			try {
				return (await api.saveScrollback(scrollbackId, text, keepalive)).saved;
			} catch {
				unsavedOutput = true;
				return false;
			}
		},
		historyText: () => {
			flushOutput();
			return term ? readNormalScreen(term, MAX_SCROLLBACK_LINES) : null;
		},
		// Closing the tab ends whatever runs in the foreground (an agent, a dev
		// server). Windows reports no foreground command, so it never asks there.
		closeWarning: () =>
			!exited && view.status?.process ? `「${view.title}」で ${view.status.process} が実行中です。もう一度閉じると終了します。` : null,
		output: () => {
			flushOutput();
			return log;
		},
		send: typeIn,
		connected: () => !ended && socket?.readyState === WebSocket.OPEN,
		paste: (text) => term?.paste(text),
		bracketedPaste: () => !!term?.getMode(2004),
		inputElement: () => term?.textarea ?? null,
		compositionEndings: () => [...compositionEndings],
		viewportY: () => term?.getViewportY() ?? 0,
		scrollBack: (lines) => term?.scrollLines(-lines),
		fontMetrics: () =>
			term?.renderer
				? { fontFamily: term.options.fontFamily, fontSize: term.options.fontSize, charWidth: term.renderer.charWidth, charHeight: term.renderer.charHeight }
				: null,
		renderStats: () => renderer?.stats() ?? null,
		holdOutput: (hold, limit) => send({ type: "smoke-backlog", hold, limit }),
		droppedReports: () => [...droppedReports],
		statusReports: () => [...statusReports],
		resizeStats: () => ({ cols: term?.cols ?? 0, rows: term?.rows ?? 0, grid: gridResizes, pty: ptyResizes, gridTimes: [...gridTimes], ptyTimes: [...ptyTimes] }),
		hooked: () => ({
			render: renderer !== null,
			readsOnce: renderer?.readsOnce ?? false,
			cursorBlink: (term?.renderer as unknown as { cursorBlink?: boolean } | undefined)?.cursorBlink ?? false,
			recolor: typeof (term?.renderer as unknown as { rgbToCSS?: unknown } | undefined)?.rgbToCSS === "function",
			copy: input?.copyHooked ?? false,
			wideGlyphs: glyphsCentred,
		}),
		selectionColors: () => {
			// Read from the renderer's private theme: the colours really used for drawing.
			const drawn = (term?.renderer as unknown as { theme?: { selectionBackground?: string; selectionForeground?: string } } | undefined)?.theme;
			return drawn?.selectionBackground && drawn.selectionForeground ? { background: drawn.selectionBackground, foreground: drawn.selectionForeground } : null;
		},
		agentScreen() {
			flushOutput();
			return agentScreen();
		},
		screenText() {
			flushOutput();
			if (!term) return "";
			const buffer = term.buffer.active;
			const rows: string[] = [];
			for (let row = 0; row < term.rows; row++) {
				// Lines are numbered from the top of the scrollback; the live
				// screen is the last `rows` of them.
				rows.push(buffer.getLine(Math.max(0, buffer.length - term.rows) + row)?.translateToString(true) ?? "");
			}
			return rows.join("\n");
		},
		configChanged() {
			if (!term) return;
			term.options.fontFamily = options.fontFamily;
			term.options.fontSize = Math.round(options.fontSize * textScale());
			input?.setCursorBlink(options.cursorBlink);
			term.renderer?.setTheme(colors());
			recolor();
			el.style.background = theme.background;
			refit();
			renderer?.redraw();
		},
		setFocused(focused) {
			paneFocused = focused;
			input?.setFocused(focused);
		},
		// Ctrl+L makes the shell redraw its prompt on a clean screen; the
		// scrollback is dropped on our side.
		clear() {
			// Not from the conversation view: what is typed there never reaches the terminal unasked.
			if (conversation.visible()) return;
			flushOutput();
			term?.clear();
			written++;
			renderer?.poke();
			send({ type: "input", data: "\x0c" });
		},
		startNow() {
			if (started) return;
			started = true;
			start().catch((error) => {
				console.error(error);
				rejectReady(error instanceof Error ? error : new Error(String(error)));
				host.replaceChildren(h("div.viewer-error", null, `ターミナルを初期化できません: ${error}`));
			});
		},
		onHide: () => conversation.setOnScreen(false),
		onShow() {
			conversation.setOnScreen(true);
			conversation.relayout();
			if (!started) {
				view.startNow();
			} else {
				refit();
				// Nothing is drawn while a terminal is hidden (see terminal-render.ts).
				renderer?.redraw();
			}
		},
		onRelayout() {
			conversation.relayout();
			// Flush the PTY resize straight away for discrete split/close layout changes
			// so full-screen programs do not print at the stale width for 100 ms.
			// When Terminal.resize() is hooked by driveRendering it already paints once
			// at the right DPR; only force a separate redraw on the unhooked fallback.
			if (refit()) {
				sendSize.flush();
				if (!renderer?.resizeHooked) renderer?.redraw();
			} else {
				renderer?.poke();
			}
		},
		focus() {
			// Under an overlay (quick open, the settings): the keyboard is its own, and comes back when it closes.
			if (overlayIsOpen()) return;
			if (conversation.visible()) conversation.focus();
			else input?.focus();
		},
		dispose() {
			disposed = true;
			look.cancel();
			conversation.dispose();
			cancelScheduledFlush();
			pendingChunks = [];
			pendingBytes = 0;
			// A closed tab's text is not kept: it would never be shown again.
			if (liveTerminals.get(scrollbackId) === view) liveTerminals.delete(scrollbackId);
			if (saveTimer) clearInterval(saveTimer);
			void api.deleteScrollback(scrollbackId).catch(() => {});
			observer.disconnect();
			window.removeEventListener("verterm-resize-end", onResizeEnd);
			observedRefit.cancel();
			sendSize.cancel();
			stopZoom();
			stopMouseWheel();
			socket?.close();
			input?.dispose();
			renderer?.dispose();
			// Clear the buffer before freeing so recycled WASM pages do not retain old text.
			try {
				term?.write("\x1b[2J\x1b[3J\x1b[H");
			} catch {
				// ignore if already closed
			}
			term?.dispose();
		},
	};
	liveTerminals.set(scrollbackId, view);
	return view;
}
