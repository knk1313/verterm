// Terminal tab: ghostty-web (libghostty's VT core compiled to WebAssembly, with
// a canvas renderer) connected to a PTY in the Bun process over a WebSocket.
//
// NOTE on "libghostty": the native libghostty renderer that cmux embeds is a
// macOS/Metal surface and cannot be hosted inside a webview, nor does it run on
// Windows. ghostty-web uses the same Ghostty terminal-emulation core, so escape
// sequence handling matches Ghostty, but drawing is done on a 2D canvas.

import { FitAddon, init, Terminal } from "ghostty-web";
import type { ClientBootstrap, TerminalStatus } from "../shared/config";
import type { RootApi } from "./api";
import { h } from "./dom";
import { icons } from "./icons";
import type { TabView } from "./layout";
import { attachTerminalInput, type TerminalInput } from "./terminal-input";
import { registerPathLinks } from "./terminal-links";
import { driveRendering, type RenderDriver } from "./terminal-render";
import { onTextScale, textScale } from "./zoom";

let wasmReady: Promise<void> | null = null;

export interface TerminalTab extends TabView {
	/** Everything the shell has printed so far (bounded); used by the smoke test. */
	output(): string;
	send(text: string): void;
	/** The text currently on screen, one line per row (for tests). */
	screenText(): string;
	/** ghostty-web's hidden input element (IME target). */
	inputElement(): HTMLTextAreaElement | null;
	whenReady: Promise<string>;
	/** Latest working directory / process / ports reported by the server. */
	status: TerminalStatus | null;
}

export interface TerminalHooks {
	onTitle(view: TabView, title: string): void;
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

export function createTerminalTab(
	boot: ClientBootstrap,
	files: RootApi,
	title: string,
	hooks: TerminalHooks,
	/** Directory to start in (a restored tab); default is the workspace folder. */
	startDirectory: string | null = null,
): TerminalTab {
	const { theme, terminal: options } = boot.config;
	const host = h("div.terminal-host");
	const el = h("div.terminal-view", null, host);

	let term: Terminal | null = null;
	let fit: FitAddon | null = null;
	let input: TerminalInput | null = null;
	let renderer: RenderDriver | null = null;
	let socket: WebSocket | null = null;
	let started = false;
	let disposed = false;
	let stopZoom = () => {};
	let exited = false;
	let log = "";
	const decoder = new TextDecoder();
	let resolveReady!: (backend: string) => void;
	let rejectReady!: (error: Error) => void;
	const whenReady = new Promise<string>((resolve, reject) => {
		resolveReady = resolve;
		rejectReady = reject;
	});
	whenReady.catch(() => {});

	const send = (message: unknown) => {
		if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
	};

	const refit = () => {
		if (!term || !fit || disposed || host.offsetWidth === 0 || host.offsetHeight === 0) return;
		try {
			// Not fit.fit(): it drops any call made within 50 ms of the previous
			// resize, and nothing asks again, so a pane that settles in two steps
			// (startup, a restored layout, a drag) kept a stale, narrow grid.
			const size = fit.proposeDimensions();
			if (size && (size.cols !== term.cols || size.rows !== term.rows)) term.resize(size.cols, size.rows);
		} catch {
			// The renderer is not measurable yet; the ResizeObserver will retry.
		}
	};

	let fitQueued = false;
	const observer = new ResizeObserver(() => {
		if (fitQueued) return;
		fitQueued = true;
		requestAnimationFrame(() => {
			fitQueued = false;
			refit();
		});
	});

	// The ANSI palette is the programs' own (an agent's colours); only the
	// default colours, the cursor and the two greens follow the app theme.
	const colors = () => ({
		background: theme.background,
		foreground: options.foreground ?? theme.text,
		cursor: theme.accent,
		cursorAccent: theme.background,
		selectionBackground: `${theme.accent}55`,
		black: "#2a2a2a",
		red: "#ff6b6b",
		green: theme.accentSoft,
		yellow: "#e6c452",
		blue: "#5aa9e6",
		magenta: "#c58af9",
		cyan: "#4dd0c8",
		white: "#cccccc",
		brightBlack: "#6b6b6b",
		brightRed: "#ff8a8a",
		brightGreen: theme.accent,
		brightYellow: "#ffd866",
		brightBlue: "#7cc0ff",
		brightMagenta: "#d9a9ff",
		brightCyan: "#6fe7df",
		brightWhite: "#f5f5f5",
	});

	const start = async () => {
		wasmReady ??= init();
		await wasmReady;
		if (disposed) return;
		term = new Terminal({
			fontFamily: options.fontFamily,
			fontSize: Math.round(options.fontSize * textScale()),
			scrollback: options.scrollback,
			cursorBlink: options.cursorBlink,
			theme: colors(),
		});
		fit = new FitAddon();
		term.loadAddon(fit);
		term.open(host);
		input = attachTerminalInput(term, host, { background: theme.background, text: options.foreground ?? theme.text });
		renderer = driveRendering(term, host);
		refit();
		observer.observe(host);

		registerPathLinks(term, {
			resolve: (text) => hooks.resolvePath(view, text),
			open: (path, line, column) => hooks.onOpenPath(view, path, line, column),
		});

		socket = files.ptySocket(term.cols, term.rows, startDirectory);
		socket.addEventListener("message", (event) => {
			if (typeof event.data === "string") {
				const message = JSON.parse(event.data) as {
					type: string;
					backend?: string;
					code?: number;
					message?: string;
					title?: string;
					body?: string;
					status?: TerminalStatus;
				};
				if (message.type === "status" && message.status) {
					view.status = message.status;
					hooks.onStatus(view, message.status);
					return;
				}
				if (message.type === "notify") {
					hooks.onNotify(view, message.title ?? "", message.body ?? "");
					return;
				}
				if (message.type === "ready") {
					resolveReady(message.backend ?? "");
					// The grid may have been resized while the socket was connecting.
					if (term) send({ type: "resize", cols: term.cols, rows: term.rows });
				} else if (message.type === "exit") {
					exited = true;
					hooks.onExit(view, message.code ?? null);
				} else if (message.type === "error") {
					term?.write(`\r\n\x1b[31m[Green] ターミナルを起動できません: ${message.message}\x1b[0m\r\n`);
					rejectReady(new Error(message.message));
				}
				return;
			}
			const bytes = new Uint8Array(event.data as ArrayBuffer);
			term?.write(bytes);
			renderer?.poke();
			log = (log + decoder.decode(bytes, { stream: true })).slice(-20_000);
		});
		socket.addEventListener("error", () => rejectReady(new Error("websocket error")));
		socket.addEventListener("close", () => {
			rejectReady(new Error("websocket closed before ready"));
			// Not a normal `exit` (that closes the tab): the backend went away.
			if (!exited && !disposed) {
				term?.write("\r\n\x1b[33m[Green] シェルとの接続が切れました。新しいタブを開いてください。\x1b[0m\r\n");
				renderer?.poke();
			}
		});

		term.onData((data) => send({ type: "input", data }));
		term.onResize(({ cols, rows }) => send({ type: "resize", cols, rows }));
		term.onTitleChange((title) => {
			if (title) hooks.onTitle(view, title);
		});
		term.onBell(() => hooks.onBell(view));
		stopZoom = onTextScale((scale) => {
			if (!term) return;
			term.options.fontSize = Math.round(options.fontSize * scale);
			refit();
			renderer?.poke();
		});
		input.focus();
	};

	const view: TerminalTab = {
		kind: "terminal",
		title,
		icon: icons.terminal,
		el,
		whenReady,
		status: null,
		state: () => (exited ? null : { kind: "terminal", cwd: view.status?.cwdPath ?? startDirectory }),
		output: () => log,
		send: (text) => send({ type: "input", data: text }),
		inputElement: () => term?.textarea ?? null,
		screenText() {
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
		// Ctrl+L makes the shell redraw its prompt on a clean screen; the
		// scrollback is dropped on our side.
		configChanged() {
			if (!term) return;
			term.options.fontFamily = options.fontFamily;
			term.options.fontSize = Math.round(options.fontSize * textScale());
			term.options.cursorBlink = options.cursorBlink;
			// Cursor and selection follow at once; text already on screen keeps
			// the colours it was drawn with until the program repaints it.
			term.renderer?.setTheme(colors());
			// Setting the option starts the blink everywhere; only the focused terminal may blink.
			term.renderer?.setCursorBlink(document.activeElement === term.textarea && options.cursorBlink);
			refit();
			renderer?.poke();
		},
		clear() {
			term?.clear();
			renderer?.poke();
			send({ type: "input", data: "\x0c" });
		},
		onShow() {
			if (!started) {
				started = true;
				start().catch((error) => {
					console.error(error);
					rejectReady(error instanceof Error ? error : new Error(String(error)));
					host.replaceChildren(h("div.viewer-error", null, `ターミナルを初期化できません: ${error}`));
				});
			} else {
				refit();
				renderer?.poke();
			}
		},
		focus() {
			input?.focus();
		},
		dispose() {
			disposed = true;
			observer.disconnect();
			stopZoom();
			socket?.close();
			input?.dispose();
			renderer?.dispose();
			term?.dispose();
		},
	};
	return view;
}
