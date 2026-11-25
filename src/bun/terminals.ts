// WebSocket side of terminal tabs: one socket = one shell on a PTY.
//   server -> view : binary frames (raw PTY output)
//                    JSON text frames: ready / exit / error / notify / status
//   view -> server : JSON text frames: input / resize
//
// Besides relaying bytes, this keeps a live picture of each terminal (working
// directory, foreground command, agent, ports) and pushes it as "status".

import type { ServerWebSocket, WebSocketHandler } from "bun";
import type { GreenConfig, TerminalStatus } from "../shared/config";
import { Utf8Chunker, utf8Locale } from "./locale";
import { OscScanner } from "./osc";
import { inspectShells, processInfoSupported } from "./process-info";
import { defaultShell, spawnPty, type PtySession } from "./pty";
import { tildePath, type RootRegistry } from "./roots";

export interface TerminalSocketData {
	cols: number;
	rows: number;
	cwd: string;
	session: PtySession | null;
	closed: boolean;
}

type Socket = ServerWebSocket<TerminalSocketData>;

interface Terminal {
	socket: Socket;
	session: PtySession;
	scanner: OscScanner;
	lastOutputAt: number;
	/** Working directory reported by the shell itself (OSC 7 / OSC 9;9). */
	reportedCwd: string | null;
	status: TerminalStatus;
	sentStatus: string;
}

/** How often to look at the shells while something is happening in a terminal. */
const POLL_MS = 1500;
/** ...and when all terminals have been quiet for a while (ps + lsof are not free). */
const IDLE_POLL_MS = 6000;
const IDLE_AFTER_MS = 8000;
/** Listening ports are re-read every this many polls. */
const PORTS_EVERY = 2;
/** A foreground command counts as busy for this long after its last output. */
const BUSY_WINDOW_MS = 2500;

const clamp = (value: number, min: number, max: number, fallback: number) =>
	Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback;
const clampCols = (value: unknown) => clamp(Number(value), 2, 500, 80);
const clampRows = (value: unknown) => clamp(Number(value), 2, 300, 24);

export function terminalSocketData(cwd: string, cols: unknown, rows: unknown): TerminalSocketData {
	return { cwd, cols: clampCols(cols), rows: clampRows(rows), session: null, closed: false };
}

function chooseShell(config: GreenConfig, smoke: boolean): { shell: string; args: string[] } {
	// Smoke tests need a predictable shell, not whatever $SHELL is.
	if (smoke) {
		return process.platform === "win32"
			? { shell: "powershell.exe", args: ["-NoLogo", "-NoProfile"] }
			: { shell: "/bin/sh", args: [] };
	}
	const fallback = defaultShell();
	const { shell, shellArgs } = config.terminal;
	return { shell: shell ?? fallback.shell, args: shellArgs ?? (shell ? [] : fallback.args) };
}

function shellEnvironment(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined) env[key] = value;
	}
	return { ...env, ...utf8Locale(env), TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "Green" };
}

export function terminalSocketHandler(
	config: GreenConfig,
	roots: RootRegistry,
	smoke: boolean,
): WebSocketHandler<TerminalSocketData> {
	const terminals = new Map<Socket, Terminal>();
	let timer: ReturnType<typeof setInterval> | null = null;
	let tick = 0;
	let polling = false;
	let lastActivityAt = Date.now();
	let lastPollAt = 0;

	const send = (socket: Socket, message: unknown) => {
		if (!socket.data.closed) socket.send(JSON.stringify(message));
	};

	const setCwd = (terminal: Terminal, path: string | null) => {
		if (!path) return;
		const rootId = roots.addForCwd(path);
		terminal.status.cwd = tildePath(path);
		terminal.status.cwdPath = path;
		terminal.status.root = rootId ? roots.info(rootId) : null;
	};

	const pushStatus = (terminal: Terminal) => {
		const serialized = JSON.stringify(terminal.status);
		if (serialized === terminal.sentStatus) return;
		terminal.sentStatus = serialized;
		send(terminal.socket, { type: "status", status: terminal.status });
	};

	const poll = async () => {
		if (polling) return; // previous round still running
		const now = Date.now();
		const idle = now - lastActivityAt > IDLE_AFTER_MS;
		if (idle && now - lastPollAt < IDLE_POLL_MS) return;
		lastPollAt = now;
		polling = true;
		try {
			const withPorts = tick++ % PORTS_EVERY === 0;
			const pids = [...terminals.values()].flatMap((terminal) => terminal.session.pid ?? []);
			const info = await inspectShells(pids, withPorts);
			const now = Date.now();
			for (const terminal of terminals.values()) {
				const found = terminal.session.pid ? info.get(terminal.session.pid) : undefined;
				if (found) {
					setCwd(terminal, found.cwd ?? terminal.reportedCwd);
					terminal.status.process = found.foreground;
					terminal.status.agent = found.agent;
					// Back at the shell prompt: the agent is gone (quit, crashed) without its hook saying so.
					if (found.foreground === null) terminal.status.agentState = null;
					if (withPorts) terminal.status.ports = found.ports;
				}
				terminal.status.busy = terminal.status.process !== null && now - terminal.lastOutputAt < BUSY_WINDOW_MS;
				pushStatus(terminal);
			}
		} finally {
			polling = false;
		}
	};

	const track = (terminal: Terminal) => {
		terminals.set(terminal.socket, terminal);
		if (processInfoSupported) timer ??= setInterval(() => void poll(), POLL_MS);
	};

	const untrack = (socket: Socket) => {
		terminals.delete(socket);
		if (terminals.size === 0 && timer) {
			clearInterval(timer);
			timer = null;
		}
	};

	return {
		async open(socket) {
			const shell = chooseShell(config, smoke);
			try {
				const session = await spawnPty({
					...shell,
					cwd: socket.data.cwd,
					cols: socket.data.cols,
					rows: socket.data.rows,
					env: shellEnvironment(),
				});
				if (socket.data.closed) {
					session.kill();
					return;
				}
				socket.data.session = session;
				const terminal: Terminal = {
					socket,
					session,
					scanner: new OscScanner(),
					lastOutputAt: 0,
					reportedCwd: null,
					status: { cwd: null, cwdPath: null, root: null, process: null, agent: null, busy: false, agentState: null, ports: [] },
					sentStatus: "",
				};
				setCwd(terminal, socket.data.cwd);
				track(terminal);
				send(socket, { type: "ready", backend: session.backend, shell: shell.shell });
				pushStatus(terminal);

				const whole = new Utf8Chunker();
				session.onData((raw) => {
					if (socket.data.closed) return;
					// Never send half of a multi-byte character (see Utf8Chunker).
					const chunk = whole.push(raw);
					if (chunk.length === 0) return;
					socket.send(chunk);
					terminal.lastOutputAt = Date.now();
					lastActivityAt = terminal.lastOutputAt;
					for (const event of terminal.scanner.feed(chunk)) {
						if (event.type === "notify") {
							send(socket, { type: "notify", title: event.title, body: event.body });
						} else if (event.type === "agent") {
							terminal.status.agentState = event.state === "exit" ? null : { agent: event.agent, state: event.state, since: Date.now() };
							pushStatus(terminal);
						} else {
							terminal.reportedCwd = event.path;
							setCwd(terminal, event.path);
							pushStatus(terminal);
						}
					}
				});
				session.onExit((code) => {
					send(socket, { type: "exit", code });
					if (!socket.data.closed) socket.close();
				});
			} catch (error) {
				send(socket, { type: "error", message: error instanceof Error ? error.message : String(error) });
				socket.close();
			}
		},
		message(socket, message) {
			const session = socket.data.session;
			if (typeof message !== "string" || !session) return;
			let parsed: { type?: string; data?: string; cols?: number; rows?: number };
			try {
				parsed = JSON.parse(message);
			} catch {
				return;
			}
			if (parsed.type === "input" && typeof parsed.data === "string") {
				lastActivityAt = Date.now();
				session.write(parsed.data);
			} else if (parsed.type === "resize") {
				session.resize(clampCols(parsed.cols), clampRows(parsed.rows));
			}
		},
		close(socket) {
			socket.data.closed = true;
			socket.data.session?.kill();
			untrack(socket);
		},
	};
}
