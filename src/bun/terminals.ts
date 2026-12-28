// WebSocket side of terminal tabs: one socket = one shell on a PTY.
//   server -> view : binary frames (raw PTY output)
//                    JSON text frames: ready / exit / error / notify / status
//   view -> server : JSON text frames: input / resize
// (The JSON shapes are TerminalServerMessage / TerminalClientMessage in
// src/shared/config.ts, shared with src/mainview/terminal.ts.)
//
// Besides relaying bytes, this keeps a live picture of each terminal (working
// directory, foreground command, agent, ports) and pushes it as "status".

import type { ServerWebSocket, WebSocketHandler } from "bun";
import { type AgentState, type VertermConfig, type TerminalClientMessage, type TerminalServerMessage, type TerminalStatus, AGENT_SESSION_ID, agentSession, sameJson } from "../shared/config";
import type { Conversations } from "./agent-conversation";
import { transcriptDetail, transcriptOf, trustedTranscript } from "./agent-transcript";
import { Utf8Chunker, utf8Locale } from "./locale";
import { OscScanner } from "./osc";
import type { PetMirror } from "./pets";
import { inspectShells, processInfoSupported } from "./process-info";
import { defaultShell, spawnPty, type PtySession } from "./pty";
import { tildePath, type RootRegistry } from "./roots";

export interface TerminalSocketData {
	/** The view's id for the tab (its saved text's id), handed to the shell as VERTERM_PANE_ID; null if it gave none. */
	pane: string | null;
	cols: number;
	rows: number;
	cwd: string;
	session: PtySession | null;
	closed: boolean;
	/** Frames held back while the socket's send buffer is full (see deliver). */
	backlog: (string | Uint8Array)[];
	backlogBytes: number;
	/** Output bytes dropped since the backlog was last empty: the view is told once it reads again. */
	droppedBytes: number;
	/** Most output the backlog may hold (smoke runs lower it, see the "smoke-backlog" message). */
	backlogLimit: number;
	/** Smoke runs only: treat the socket as full, as if the view had stopped reading. */
	held: boolean;
	/** Output bytes sent that the view has not yet said it wrote into its terminal (see OUTPUT_WINDOW_BYTES). */
	unackedBytes: number;
	/** Outgoing PTY chunks waiting for the current coalescing window to flush. */
	pendingOutput: Uint8Array[];
	pendingOutputBytes: number;
	coalesceTimer: ReturnType<typeof setTimeout> | null;
	/** Smoke runs only: wait this long before starting the shell, as a slow start (Windows' ConPTY) does. */
	startDelayMs: number;
	/** What the view sent before the shell was started (typing, a resize): replayed to it once it is. */
	early: string[];
	/** The shell has exited: nothing takes keys or a size now; the view closes the socket once it has taken "exit". */
	exiting: boolean;
}

type Socket = ServerWebSocket<TerminalSocketData>;

/** A message from the view before validation: any field of any of its kinds, each possibly missing or of another type. */
type Unchecked<T> = { [K in T extends unknown ? keyof T : never]?: unknown };

interface Terminal {
	socket: Socket;
	session: PtySession;
	scanner: OscScanner;
	lastOutputAt: number;
	/** Working directory reported by the shell itself (OSC 7 / OSC 9;9). */
	reportedCwd: string | null;
	/** The foreground process group last seen, and whether the shell's directory is still to be looked up since it changed (see poll). */
	foregroundGroup: number | null;
	cwdDue: boolean;
	status: TerminalStatus;
	sentStatus: string;
	/** When the agent's hook last reported a state: a poll that began before it cannot say the agent is gone. */
	agentStateAt: number;
	/** This terminal's state file for the desktop pet (see pets.ts). */
	petKey: string;
	/** The transcript Claude Code's hook last named, being checked or kept for the conversation view. */
	transcript: string | null;
}

/** How often to look at the shells while something is happening in a terminal. */
const POLL_MS = 1500;
/** ...and when all terminals have been quiet for a while (ps + lsof are not free). */
const IDLE_POLL_MS = 6000;
const IDLE_AFTER_MS = 8000;
/**
 * Listening ports are re-read at most this often: `lsof -iTCP` lists every
 * socket on the machine, and a server's port matters for longer than a few
 * seconds.
 */
const PORTS_MS = 10_000;
/** A foreground command counts as busy for this long after its last output. */
const BUSY_WINDOW_MS = 2500;
/** A typed `claude --resume` may take this long until Claude Code is seen running. */
const RESUME_WAIT_MS = 30_000;
/**
 * When to read an agent's transcript after its hook reports (ms after the report;
 * see describeAgent): the hook can run a moment before the agent's last words
 * reach the file, so a read that finds nothing is tried again.
 */
const TRANSCRIPT_READS_MS = [250, 1000, 2500];
/**
 * Most output kept back for a view that is behind. Nearly all of what waits is
 * here now (only OUTPUT_WINDOW_BYTES is on its way), where it used to sit in the
 * socket's buffer and the WebView as well: large enough that an output with an
 * end (a big `cat`, a long build log) still arrives whole.
 */
const MAX_BACKLOG_BYTES = 256 * 1024 * 1024;
/** ...and for all terminals together: several printing faster than the view draws must not each take the full share of memory. */
const MAX_TOTAL_BACKLOG_BYTES = 512 * 1024 * 1024;
/**
 * Most output on its way to a view that has not yet written it into its
 * terminal. A program can print faster than the view draws (`yes`, a huge
 * `cat`): without a limit, tens of megabytes sat in the socket's buffer and
 * the WebView's queue, where nothing can take them back, and Ctrl+C seemed to
 * do nothing for seconds while they were drawn. The rest waits in the backlog
 * here, which an interrupt empties (see the "input" message).
 */
const OUTPUT_WINDOW_BYTES = 2 * 1024 * 1024;
/** An interrupt discards the output still waiting here only when it is at least this much: a line or two is not worth a gap. */
const INTERRUPT_DISCARD_BYTES = 256 * 1024;
/** Leading-edge coalescing window for PTY bursts (ms); first chunk after idle goes out at once. */
const COALESCE_MS = 8;
/** Flush coalesced PTY output immediately once buffered bytes reach this size. */
const COALESCE_MAX_BYTES = 64 * 1024;

const clamp = (value: number, min: number, max: number, fallback: number) =>
	Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback;
const clampCols = (value: unknown) => clamp(Number(value), 2, 500, 80);
const clampRows = (value: unknown) => clamp(Number(value), 2, 300, 24);

export function terminalSocketData(cwd: string, cols: unknown, rows: unknown, pane: string | null = null): TerminalSocketData {
	return { pane, cwd, cols: clampCols(cols), rows: clampRows(rows), session: null, closed: false, backlog: [], backlogBytes: 0, droppedBytes: 0, backlogLimit: MAX_BACKLOG_BYTES, held: false, unackedBytes: 0, pendingOutput: [], pendingOutputBytes: 0, coalesceTimer: null, exiting: false, early: [], startDelayMs: 0 };
}

function chooseShell(config: VertermConfig, smoke: boolean): { shell: string; args: string[] } {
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

/**
 * Markers Claude Code sets on the processes it starts, naming its own session.
 * When verTerm itself was started from Claude Code (`npm run dev` run by
 * Claude), its shells would inherit them, and a Claude Code opened in such a
 * shell takes itself for a child of that session: it stops saving its
 * transcript ("inherited CLAUDE_CODE_CHILD_SESSION marker"), so the sidebar's
 * pending-permission and last-reply rows never appear. Settings a user exports
 * on purpose (CLAUDE_CODE_MAX_RETRIES, CLAUDE_CODE_USE_BEDROCK, ANTHROPIC_*)
 * are not markers and pass through.
 */
const CLAUDE_SESSION_MARKERS = [
	/^CLAUDECODE$/,
	/^CLAUDE_PID$/,
	/^CLAUDE_CODE_ENTRYPOINT$/,
	/^CLAUDE_CODE_EXECPATH$/,
	/^CLAUDE_CODE_CHILD_/, // CHILD_SESSION, CHILD_NOTES_DIR
	/^CLAUDE_CODE_SESSION_/, // SESSION_ID, SESSION_ORIGIN, SESSION_CREATED_AT_MS, ...
	/^CLAUDE_CODE_SSE_PORT$/, // the IDE connection of the parent session
	/^CLAUDE_CODE_MESSAGING_/, // the parent's socket and its token
];

/** The environment without the parent Claude Code session's markers. */
function withoutClaudeSessionMarkers(env: Record<string, string | undefined>): Record<string, string> {
	const kept: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (value !== undefined && !CLAUDE_SESSION_MARKERS.some((marker) => marker.test(key))) kept[key] = value;
	}
	return kept;
}

function shellEnvironment(extra: Record<string, string>): Record<string, string> {
	const env = withoutClaudeSessionMarkers(process.env);
	return { ...env, ...utf8Locale(env), TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "verTerm", ...extra };
}

/** How long the output of a shell that exited may take to reach the view before its socket is closed anyway. */
const EXIT_DRAIN_MS = 30_000;

/** At most this many messages, and this much text, wait for a shell that is still starting (a paste is one message). */
const MAX_EARLY_MESSAGES = 1000;
const MAX_EARLY_CHARS = 4 * 1024 * 1024;

export function terminalSocketHandler(
	config: VertermConfig,
	roots: RootRegistry,
	smoke: boolean,
	/** More variables for the shell of the tab `pane` (the `verterm` command's, see src/bun/control.ts). */
	extraEnv: (pane: string | null, env: Record<string, string | undefined>) => Record<string, string> = () => ({}),
	/** Mirrors each terminal's agent state onto the desktop pet (claude-pets), if it is installed. */
	pets: PetMirror | null = null,
	/** Kept holding the terminals that have a running shell (for resources.ts). */
	shells: Set<TerminalSocketData> = new Set(),
	/** Where each terminal's transcript is kept for the conversation view (see agent-conversation.ts). */
	conversations: Conversations | null = null,
	/** Whether Claude Code tells us, through our hooks, what it does. */
	hooked: () => Promise<boolean> = async () => false,
): WebSocketHandler<TerminalSocketData> {
	const terminals = new Map<Socket, Terminal>();
	let timer: ReturnType<typeof setInterval> | null = null;
	let lastPortsAt = 0;
	let polling = false;
	let lastActivityAt = Date.now();
	let lastPollAt = 0;
	/** Output bytes waiting in all the terminals' backlogs (the sum of their backlogBytes). */
	let totalBacklogBytes = 0;
	const countBacklog = (data: TerminalSocketData, bytes: number) => {
		data.backlogBytes += bytes;
		totalBacklogBytes += bytes;
	};

	// Bun's send() drops a frame (and returns 0) once more than the socket's
	// backpressureLimit (16 MB by default) is waiting to go out. The PTY cannot
	// be paused, so rather than lose output, a refused frame and everything
	// after it (to keep the order) wait here until the socket drains.
	//
	// A view that stops reading altogether (its page stopped or hung) would
	// make that grow without bound, so past backlogLimit the output is dropped
	// (#83): from then until the backlog has gone out, so the gap is in one
	// place, and the view is then told how much is missing ("dropped"). The
	// JSON messages (status, notify, exit, ...) are small and never dropped.
	const sent = (socket: Socket, frame: string | Uint8Array) => {
		const { data } = socket;
		if (data.held) return false;
		if (typeof frame === "string") return socket.send(frame) !== 0;
		// Output: only while the view keeps up (it says how much it has written, the "ack" message).
		if (data.unackedBytes >= OUTPUT_WINDOW_BYTES || socket.send(frame) === 0) return false;
		data.unackedBytes += frame.length;
		return true;
	};
	/**
	 * Ctrl+C in a terminal whose tty flushes on interrupt: drop the output still
	 * waiting here, as the kernel drops what it holds. The gap is told like any other.
	 */
	const discardWaitingOutput = (socket: Socket) => {
		const { data } = socket;
		const waiting = data.backlogBytes + data.pendingOutputBytes;
		if (waiting < INTERRUPT_DISCARD_BYTES) return;
		data.pendingOutput = [];
		data.pendingOutputBytes = 0;
		data.backlog = data.backlog.filter((frame) => typeof frame === "string"); // the small JSON messages stay, in order
		countBacklog(data, -data.backlogBytes);
		data.droppedBytes += waiting;
		flush(socket);
	};
	const flush = (socket: Socket) => {
		const { data } = socket;
		while (data.backlog.length > 0 && !data.closed) {
			const frame = data.backlog[0]!;
			if (!sent(socket, frame)) return; // still full: wait for the next drain
			data.backlog.shift();
			if (typeof frame !== "string") countBacklog(data, -frame.length);
		}
		// The gap is told once the socket takes it. Until then it stays open (output is
		// still dropped into it, see deliver): a notice parked in the backlog closed the
		// gap while the view was still not reading, and the same gap was told twice.
		if (data.backlog.length === 0 && data.droppedBytes > 0 && !data.closed) {
			const notice = JSON.stringify({ type: "dropped", bytes: data.droppedBytes } satisfies TerminalServerMessage);
			if (sent(socket, notice)) data.droppedBytes = 0;
		}
	};
	const deliver = (socket: Socket, frame: string | Uint8Array) => {
		const { data } = socket;
		if (data.closed) return;
		const output = typeof frame !== "string";
		if (output && data.droppedBytes > 0) {
			// The backlog went out: tell the view about the gap first.
			if (data.backlog.length === 0) flush(socket);
			// Not told yet (the backlog, or the notice itself, is still waiting): this output falls into the same gap.
			// On purpose, though the backlog may have room again: output kept after a gap whose notice has not
			// gone out would reach the view before the notice, and the gap would show in the wrong place.
			// The socket refuses the small notice only while its send buffer is full; it goes out on the next drain.
			if (data.droppedBytes > 0) {
				data.droppedBytes += frame.length;
				return;
			}
		}
		if (data.backlog.length === 0 && sent(socket, frame)) return;
		if (output && (data.backlogBytes + frame.length > data.backlogLimit || totalBacklogBytes + frame.length > MAX_TOTAL_BACKLOG_BYTES)) {
			if (data.droppedBytes === 0) console.error("[verterm] terminal output dropped: the view is not reading it");
			data.droppedBytes += frame.length;
			return;
		}
		data.backlog.push(frame);
		if (output) countBacklog(data, frame.length);
		flush(socket);
	};

	const mergeChunks = (chunks: Uint8Array[], totalBytes: number): Uint8Array => {
		if (chunks.length === 1) return chunks[0]!;
		const merged = new Uint8Array(totalBytes);
		let offset = 0;
		for (const part of chunks) {
			merged.set(part, offset);
			offset += part.length;
		}
		return merged;
	};
	const flushPendingOutput = (socket: Socket) => {
		const { data } = socket;
		if (data.pendingOutput.length === 0) return;
		const frame = mergeChunks(data.pendingOutput, data.pendingOutputBytes);
		data.pendingOutput = [];
		data.pendingOutputBytes = 0;
		deliver(socket, frame);
	};
	const armCoalesce = (socket: Socket) => {
		const { data } = socket;
		if (data.coalesceTimer !== null || data.closed) return;
		data.coalesceTimer = setTimeout(() => {
			data.coalesceTimer = null;
			if (data.closed || data.pendingOutput.length === 0) return;
			flushPendingOutput(socket);
			// Keep coalescing while a burst continues; return to leading-edge mode once quiet.
			armCoalesce(socket);
		}, COALESCE_MS);
	};
	const enqueueOutput = (socket: Socket, chunk: Uint8Array) => {
		const { data } = socket;
		if (data.closed) return;
		// While held (smoke backlog test) or idle, deliver immediately so keystroke echo has zero added latency.
		if (data.held || (data.coalesceTimer === null && data.pendingOutput.length === 0)) {
			deliver(socket, chunk);
			if (!data.held) armCoalesce(socket);
			return;
		}
		data.pendingOutput.push(chunk);
		data.pendingOutputBytes += chunk.length;
		if (data.pendingOutputBytes >= COALESCE_MAX_BYTES) flushPendingOutput(socket);
		else armCoalesce(socket);
	};

	const send = (socket: Socket, message: TerminalServerMessage) => {
		flushPendingOutput(socket);
		deliver(socket, JSON.stringify(message));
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
		pets?.mirror(terminal.petKey, terminal.status);
	};

	/** Add a line from the agent's transcript to the state it just reported, unless a newer report replaced it meanwhile. */
	const describeAgent = async (terminal: Terminal, state: AgentState, transcript: string) => {
		if (state.state === "running") return;
		let waited = 0;
		for (const at of TRANSCRIPT_READS_MS) {
			await new Promise((resolve) => setTimeout(resolve, at - waited));
			waited = at;
			// A newer report replaced this one: only the newest is read (output full of reports costs one read).
			if (terminal.status.agentState !== state) return;
			const detail = await transcriptDetail(transcript, state.state, at === TRANSCRIPT_READS_MS.at(-1));
			if (terminal.status.agentState !== state) return;
			if (detail) {
				if (detail.text) state.detail = detail.text;
				state.asking = detail.asking;
				pushStatus(terminal);
				return;
			}
		}
	};

	const forgetConversation = (terminal: Terminal) => {
		terminal.transcript = null;
		const { pane } = terminal.socket.data;
		if (pane) conversations?.forget(pane, terminal);
		delete terminal.status.conversation;
	};

	/** Keep the transcript a report named for the conversation view, once it is one we read. */
	const keepConversation = async (terminal: Terminal, transcript: string) => {
		const { pane } = terminal.socket.data;
		if (!pane || !conversations || terminal.transcript === transcript) return;
		terminal.transcript = transcript;
		let waited = 0;
		// A new session's file may not be there yet when its first hook runs.
		for (const at of TRANSCRIPT_READS_MS) {
			await new Promise((resolve) => setTimeout(resolve, at - waited));
			waited = at;
			if (terminal.transcript !== transcript || terminal.socket.data.closed) return;
			const trusted = await trustedTranscript(transcript).catch(() => null);
			if (terminal.transcript !== transcript || terminal.socket.data.closed) return;
			if (trusted) {
				conversations.set(pane, terminal, trusted);
				terminal.status.conversation = true;
				pushStatus(terminal);
				return;
			}
		}
		terminal.transcript = null; // try again on the next report
	};

	/**
	 * verTerm itself typed the command that resumes Claude Code's session `id`: its conversation is known
	 * once Claude Code runs, also where its settings do not have our SessionStart hook yet. Not without
	 * our other hooks: nothing would say when it asks for a permission, or that /clear ended it.
	 */
	const awaitResumed = async (terminal: Terminal, id: string) => {
		const since = Date.now();
		while (Date.now() - since < RESUME_WAIT_MS) {
			await Bun.sleep(1000);
			if (terminal.socket.data.closed || terminal.transcript) return;
			if (terminal.status.agent !== "claude" || terminal.status.process === null) continue;
			const path = (await hooked()) ? await transcriptOf(id) : null;
			if (path && !terminal.transcript && !terminal.socket.data.closed) void keepConversation(terminal, path);
			return;
		}
	};

	const poll = async () => {
		if (polling) return; // previous round still running
		const now = Date.now();
		const idle = now - lastActivityAt > IDLE_AFTER_MS;
		if (idle && now - lastPollAt < IDLE_POLL_MS) return;
		lastPollAt = now;
		const pollStartedAt = now;
		polling = true;
		try {
			const withPorts = lastPollAt - lastPortsAt >= PORTS_MS;
			if (withPorts) lastPortsAt = lastPollAt;
			const pids = [...terminals.values()].flatMap((terminal) => terminal.session.pid ?? []);
			// While a program runs in the foreground (an agent, a server), the
			// shell waits for it and cannot change directory: its cwd is looked
			// up again once it is back at its prompt. A new command seen since
			// the last look (the shell may have run `cd` in between) gets one
			// look while it runs: the shell's directory stays as it was then.
			const cwdPids = [...terminals.values()].flatMap((terminal) => (terminal.status.process === null || terminal.cwdDue ? (terminal.session.pid ?? []) : []));
			const info = await inspectShells(pids, withPorts, cwdPids);
			const now = Date.now();
			for (const terminal of terminals.values()) {
				const found = terminal.session.pid ? info.get(terminal.session.pid) : undefined;
				if (found) {
					const looked = cwdPids.includes(terminal.session.pid!);
					setCwd(terminal, found.cwd ?? (looked ? terminal.reportedCwd : null));
					terminal.cwdDue = !looked && found.group !== terminal.foregroundGroup;
					terminal.foregroundGroup = found.group;
					terminal.status.process = found.foreground;
					terminal.status.agent = found.agent;
					// Back at the shell prompt: the agent is gone (quit, crashed) without its hook saying so.
					// Not when the hook reported after this round looked: the shell may have been at
					// its prompt then and started the agent since (the look takes a while on macOS).
					// Its conversation is over too: nothing to resume after a restart.
					if (found.foreground === null && terminal.agentStateAt < pollStartedAt) {
						terminal.status.agentState = null;
						terminal.status.agentSession = null;
						forgetConversation(terminal);
					}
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

	const handler: WebSocketHandler<TerminalSocketData> = {
		async open(socket) {
			const shell = chooseShell(config, smoke);
			if (socket.data.startDelayMs > 0) await Bun.sleep(socket.data.startDelayMs);
			try {
				const session = await spawnPty({
					...shell,
					cwd: socket.data.cwd,
					cols: socket.data.cols,
					rows: socket.data.rows,
					env: shellEnvironment(extraEnv(socket.data.pane, process.env)),
				});
				if (socket.data.closed) {
					session.kill();
					return;
				}
				socket.data.session = session;
				shells.add(socket.data);
				const terminal: Terminal = {
					socket,
					session,
					scanner: new OscScanner(),
					lastOutputAt: 0,
					reportedCwd: null,
					foregroundGroup: null,
					cwdDue: false,
					status: { cwd: null, cwdPath: null, root: null, process: null, agent: null, busy: false, agentState: null, agentSession: null, ports: [] },
					sentStatus: "",
					agentStateAt: 0,
					petKey: pets?.key(socket.data.pane) ?? "",
					transcript: null,
				};
				setCwd(terminal, socket.data.cwd);
				track(terminal);
				send(socket, { type: "ready", backend: session.backend });
				pushStatus(terminal);

				const whole = new Utf8Chunker();
				session.onData((raw) => {
					if (socket.data.closed) return;
					// Never send half of a multi-byte character (see Utf8Chunker).
					const chunk = whole.push(raw);
					if (chunk.length === 0) return;
					enqueueOutput(socket, chunk);
					terminal.lastOutputAt = Date.now();
					lastActivityAt = terminal.lastOutputAt;
					for (const event of terminal.scanner.feed(chunk)) {
						if (event.type === "notify") {
							send(socket, { type: "notify", title: event.title, body: event.body });
						} else if (event.type === "session") {
							const reported = agentSession(event);
							if (reported && !sameJson(reported, terminal.status.agentSession)) {
								terminal.status.agentSession = reported;
								terminal.agentStateAt = Date.now();
								pushStatus(terminal);
							}
						} else if (event.type === "agent") {
							if (event.state === "start") {
								// A session opened or resumed, before anything is sent to it: only its conversation is news.
								terminal.agentStateAt = Date.now();
								if (event.agent === "claude" && event.transcript) void keepConversation(terminal, event.transcript);
								continue;
							}
							const previous = terminal.status.agentState;
							const state: AgentState | null = event.state === "exit" ? null : { agent: event.agent, state: event.state, since: Date.now() };
							// The same state again: keep its line until the new read replaces it, instead of blinking.
							if (state && previous?.agent === state.agent && previous.state === state.state) {
								state.detail = previous.detail;
								state.asking = previous.asking;
							}
							terminal.status.agentState = state;
							// Not dropped on "exit": quitting verTerm ends the agent (SessionEnd) possibly before the layout
							// is saved, and the conversation must still be there to resume. Back at the prompt drops it.
							terminal.agentStateAt = Date.now();
							// Claude Code's transcripts only: other agents' are not read.
							if (!state || state.agent !== "claude") forgetConversation(terminal);
							else if (event.transcript) void keepConversation(terminal, event.transcript);
							pushStatus(terminal);
							if (state && state.state !== "running" && event.transcript) void describeAgent(terminal, state, event.transcript);
						} else {
							terminal.reportedCwd = event.path;
							setCwd(terminal, event.path);
							pushStatus(terminal);
						}
					}
				});
				session.onExit((code) => {
					// Told ahead of the output still waiting: from now on keys go nowhere (`verterm send` must not
					// say they went). Straight to the socket, past the backlog; it is a few bytes. When the socket
					// is full (a slow view, just when this matters) Bun refuses it: it then goes first in the backlog.
					const ended = JSON.stringify({ type: "ended" } satisfies TerminalServerMessage);
					if (!socket.data.closed && socket.send(ended) === 0) socket.data.backlog.unshift(ended);
					// Nothing more to watch: the pid may soon be another process's. The pet's session ends with the shell.
					// Not after the socket closed (a closed tab, a reload): close() did both, and a newer tab of the
					// same pane may hold the pet's key by now.
					if (!socket.data.closed) {
						forgetConversation(terminal);
						pets?.end(terminal.petKey);
						untrack(socket);
						shells.delete(socket.data);
					}
					// Not closed here, nor once the output still waiting for a slow view (a long `cat` just before
					// `exit`) has gone out: the view closes the socket when it takes "exit". Closed from this side
					// right after the last frames, WebKit (macOS) lost some of them and the "exit" behind them, leaving
					// a tab that stayed open (seen on CI when the output went out from a message's handler).
					send(socket, { type: "exit", code });
					socket.data.exiting = true;
					// A view that stopped reading (#83) would keep the socket, and its backlog, forever.
					setTimeout(() => {
						if (!socket.data.closed) socket.close();
					}, EXIT_DRAIN_MS);
				});
				// Starting the shell takes a while (on Windows, loading the ConPTY library first):
				// keys typed and resizes made meanwhile reach it now, in order, instead of being lost.
				const early = socket.data.early;
				socket.data.early = [];
				if (!socket.data.exiting) for (const message of early) void handler.message?.(socket, message);
			} catch (error) {
				send(socket, { type: "error", message: error instanceof Error ? error.message : String(error) });
				socket.close();
			}
		},
		message(socket, message) {
			const session = socket.data.session;
			if (typeof message !== "string") return;
			if (!session) {
				if (socket.data.closed) return;
				const kept = socket.data.early.reduce((sum, each) => sum + each.length, 0);
				if (socket.data.early.length < MAX_EARLY_MESSAGES && kept + message.length <= MAX_EARLY_CHARS) socket.data.early.push(message);
				else console.error("[verterm] input typed while a shell was starting was dropped: too much of it");
				return;
			}
			let parsed: Unchecked<TerminalClientMessage>;
			try {
				parsed = JSON.parse(message);
			} catch {
				return;
			}
			// The shell has exited (its last output may still be on the way): nothing takes keys or a size now.
			if (socket.data.exiting && (parsed.type === "input" || parsed.type === "resize")) return;
			if (parsed.type === "input" && typeof parsed.data === "string") {
				lastActivityAt = Date.now();
				if (parsed.data.includes("\x03") && session.interruptDiscardsOutput()) discardWaitingOutput(socket);
				session.write(parsed.data);
			} else if (parsed.type === "resuming" && typeof parsed.id === "string" && AGENT_SESSION_ID.test(parsed.id)) {
				const terminal = terminals.get(socket);
				if (terminal) void awaitResumed(terminal, parsed.id);
			} else if (parsed.type === "ack") {
				const bytes = Number(parsed.bytes);
				if (Number.isFinite(bytes) && bytes > 0) socket.data.unackedBytes = Math.max(0, socket.data.unackedBytes - bytes);
				flush(socket);
			} else if (parsed.type === "resize") {
				session.resize(clampCols(parsed.cols), clampRows(parsed.rows));
			} else if (parsed.type === "smoke-backlog" && smoke) {
				// Smoke runs: stand in for a view that stopped reading, with a small limit.
				flushPendingOutput(socket);
				socket.data.held = parsed.hold === true;
				socket.data.backlogLimit = parsed.hold === true && typeof parsed.limit === "number" ? Math.max(0, parsed.limit) : MAX_BACKLOG_BYTES;
				flush(socket);
			}
		},
		drain(socket) {
			flush(socket);
		},
		close(socket) {
			socket.data.closed = true;
			if (socket.data.coalesceTimer !== null) {
				clearTimeout(socket.data.coalesceTimer);
				socket.data.coalesceTimer = null;
			}
			socket.data.pendingOutput = [];
			socket.data.pendingOutputBytes = 0;
			socket.data.backlog = [];
			countBacklog(socket.data, -socket.data.backlogBytes);
			socket.data.droppedBytes = 0;
			socket.data.early = [];
			socket.data.session?.kill();
			shells.delete(socket.data);
			const terminal = terminals.get(socket); // gone already when the shell exited first
			if (terminal) {
				forgetConversation(terminal);
				pets?.end(terminal.petKey);
			}
			untrack(socket);
		},
	};
	return handler;
}
