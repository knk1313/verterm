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
import { answerPrompt, JUDGED_MS, PROMPT_JUDGE, promptRequestWaiting, type PromptJudging, readPromptRequest, realJudging, type Resend, writePromptReply } from "./direct-prompt";
import type { AgentState, TaskContext, TaskModel, VertermConfig, TerminalClientMessage, TerminalServerMessage, TerminalStatus } from "../shared/config";
import { TASK_CONTEXTS, TASK_MODELS } from "../shared/config";
import { BracketedPasteWatch, dispatchTask, TypingLine, type ModelReader, resendPrompt, type TypingTarget } from "./claude-typing";
import { claudeModel } from "./task-judge";
import { transcriptDetail } from "./agent-transcript";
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
	/** Frames held back while the socket's send buffer is full (see deliver). */
	backlog: (string | Uint8Array)[];
	backlogBytes: number;
	/** Output bytes dropped since the backlog was last empty: the view is told once it reads again. */
	droppedBytes: number;
	/** Most output the backlog may hold (smoke runs lower it, see the "smoke-backlog" message). */
	backlogLimit: number;
	/** Smoke runs only: treat the socket as full, as if the view had stopped reading. */
	held: boolean;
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
	/** The prompt verTerm is about to send again after switching the model (or the queue's, judged already). */
	resent: { current: Resend | null };
	/** Whether the program asked for bracketed paste (DECSET 2004), as last seen in its output. */
	bracketedPaste: BracketedPasteWatch;
	/** When the agent's hook last reported taking a prompt (OSC verterm-turn), null until it has. Typing compares it with when it pressed Enter, so an old one counts for nothing. */
	turnStartedAt: number | null;
	/** When the agent's hook last reported a state: a poll that began before it cannot say the agent is gone. */
	agentStateAt: number;
	/** What verTerm is typing into the terminal (src/bun/claude-typing.ts), one thing at a time. */
	typing: TypingLine;
}

/** How verTerm types into Claude Code: the status line to confirm /model, and whether Claude Code is there. Smoke runs stand in for both. */
export interface TypingDeps {
	readModel: ModelReader;
	claudeHere(status: TerminalStatus): boolean;
}

export const realTyping: TypingDeps = {
	readModel: claudeModel,
	claudeHere: (status) => status.agentState?.agent === "claude",
};

/** Smoke runs: no Claude Code. The shell stands in for it, and the status line confirms any model at once. */
export const SMOKE_TYPING: TypingDeps = {
	readModel: async () => ({ id: "claude-sonnet-5-5", displayName: "Sonnet 5.5", sessionId: null, at: Date.now() }),
	claudeHere: () => true,
};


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
/**
 * When to read an agent's transcript after its hook reports (ms after the report;
 * see describeAgent): the hook can run a moment before the agent's last words
 * reach the file, so a read that finds nothing is tried again.
 */
const TRANSCRIPT_READS_MS = [250, 1000, 2500];
/** Most output kept back for a view that is not reading (on top of Bun's own send buffer). */
const MAX_BACKLOG_BYTES = 64 * 1024 * 1024;

const clamp = (value: number, min: number, max: number, fallback: number) =>
	Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback;
const clampCols = (value: unknown) => clamp(Number(value), 2, 500, 80);
const clampRows = (value: unknown) => clamp(Number(value), 2, 300, 24);

export function terminalSocketData(cwd: string, cols: unknown, rows: unknown): TerminalSocketData {
	return { cwd, cols: clampCols(cols), rows: clampRows(rows), session: null, closed: false, backlog: [], backlogBytes: 0, droppedBytes: 0, backlogLimit: MAX_BACKLOG_BYTES, held: false };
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

/** "…/<session id>.jsonl" → the session id; null for anything else. */
export function sessionFromTranscript(path: string | undefined): string | null {
	const name = path?.split("/").pop() ?? "";
	return /^[A-Za-z0-9-]{1,80}\.jsonl$/.test(name) ? name.slice(0, -6) : null;
}

/** The environment without the parent Claude Code session's markers. */
export function withoutClaudeSessionMarkers(env: Record<string, string | undefined>): Record<string, string> {
	const kept: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (value !== undefined && !CLAUDE_SESSION_MARKERS.some((marker) => marker.test(key))) kept[key] = value;
	}
	return kept;
}

function shellEnvironment(): Record<string, string> {
	const env = withoutClaudeSessionMarkers(process.env);
	return { ...env, ...utf8Locale(env), TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "verTerm" };
}

export function terminalSocketHandler(
	config: VertermConfig,
	roots: RootRegistry,
	smoke: boolean,
	/** Where verTerm's hook leaves prompts typed into Claude Code (a scratch folder in smoke runs). */
	promptDir = PROMPT_JUDGE,
	/** How prompts are judged: null shows sample data (no model is asked); smoke runs pass a stand-in. */
	judging: PromptJudging | null = realJudging,
	typing: TypingDeps = realTyping,
): WebSocketHandler<TerminalSocketData> {
	const terminals = new Map<Socket, Terminal>();
	let timer: ReturnType<typeof setInterval> | null = null;
	let lastPortsAt = 0;
	let polling = false;
	let lastActivityAt = Date.now();
	let lastPollAt = 0;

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
	const sent = (socket: Socket, frame: string | Uint8Array) => !socket.data.held && socket.send(frame) !== 0;
	const flush = (socket: Socket) => {
		const { data } = socket;
		while (data.backlog.length > 0 && !data.closed) {
			const frame = data.backlog[0]!;
			if (!sent(socket, frame)) return; // still full: wait for the next drain
			data.backlog.shift();
			if (typeof frame !== "string") data.backlogBytes -= frame.length;
		}
		if (data.backlog.length === 0 && data.droppedBytes > 0 && !data.closed) {
			const notice = JSON.stringify({ type: "dropped", bytes: data.droppedBytes } satisfies TerminalServerMessage);
			data.droppedBytes = 0;
			if (!sent(socket, notice)) data.backlog.push(notice);
		}
	};
	const deliver = (socket: Socket, frame: string | Uint8Array) => {
		const { data } = socket;
		if (data.closed) return;
		const output = typeof frame !== "string";
		if (output && data.droppedBytes > 0) {
			if (data.backlog.length > 0) {
				data.droppedBytes += frame.length;
				return;
			}
			flush(socket); // the backlog went out: tell the view about the gap first
		}
		if (data.backlog.length === 0 && sent(socket, frame)) return;
		if (output && data.backlogBytes + frame.length > data.backlogLimit) {
			if (data.droppedBytes === 0) console.error("[verterm] terminal output dropped: the view is not reading it");
			data.droppedBytes += frame.length;
			return;
		}
		data.backlog.push(frame);
		if (output) data.backlogBytes += frame.length;
		flush(socket);
	};

	const send = (socket: Socket, message: TerminalServerMessage) => deliver(socket, JSON.stringify(message));

	const typingTarget = (terminal: Terminal): TypingTarget => ({
		write: (data) => {
			lastActivityAt = Date.now();
			terminal.session.write(data);
		},
		lastOutputAt: () => terminal.lastOutputAt,
		bracketedPaste: () => terminal.bracketedPaste.on,
		claudeHere: () => typing.claudeHere(terminal.status),
		cwd: () => terminal.status.cwdPath,
		sessionId: () => terminal.status.agentState?.sessionId ?? null,
		turnStartedAt: () => terminal.turnStartedAt,
		markJudged: (prompt) => {
			terminal.resent.current = { prompt: prompt.slice(0, 200_000), until: Date.now() + JUDGED_MS };
		},
		closed: () => terminal.socket.data.closed,
	});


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

	/** Add a line from the agent's transcript to the state it just reported, unless a newer report replaced it meanwhile. */
	const describeAgent = async (terminal: Terminal, state: AgentState, transcript: string) => {
		if (state.state === "running") return;
		let waited = 0;
		for (const at of TRANSCRIPT_READS_MS) {
			await new Promise((resolve) => setTimeout(resolve, at - waited));
			waited = at;
			// A newer report replaced this one: only the newest is read (output full of reports costs one read).
			if (terminal.status.agentState !== state) return;
			const detail = await transcriptDetail(transcript, state.state);
			if (terminal.status.agentState !== state) return;
			if (detail) {
				state.detail = detail.text;
				state.asking = detail.asking;
				pushStatus(terminal);
				return;
			}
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
					if (found.foreground === null && terminal.agentStateAt < pollStartedAt) terminal.status.agentState = null;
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
					foregroundGroup: null,
					cwdDue: false,
					status: { cwd: null, cwdPath: null, root: null, process: null, agent: null, busy: false, agentState: null, ports: [] },
					sentStatus: "",
					resent: { current: null },
					bracketedPaste: new BracketedPasteWatch(),
					turnStartedAt: null,
					agentStateAt: 0,
					typing: new TypingLine(),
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
					deliver(socket, chunk);
					terminal.lastOutputAt = Date.now();
					terminal.bracketedPaste.feed(chunk);
					lastActivityAt = terminal.lastOutputAt;
					for (const event of terminal.scanner.feed(chunk)) {
						if (event.type === "notify") {
							send(socket, { type: "notify", title: event.title, body: event.body });
						} else if (event.type === "prompt") {
							const request = readPromptRequest(event.id, promptDir);
							if (request === null) continue;
							void answerPrompt(request, config, terminal.resent, judging).then((answer) => {
								// The hook gave up (and took its request away): too late to answer or to send again,
								// and nothing is being sent again, so other prompts are judged as usual.
								if (answer.reply === null || !promptRequestWaiting(event.id, promptDir)) {
									if (answer.resend) terminal.resent.current = null;
									return;
								}
								// Sent again only when the hook took the "block": otherwise the prompt went through as it was.
								const delivered = writePromptReply(event.id, answer.reply, promptDir);
								const resend = answer.resend;
								if (delivered && resend && !socket.data.closed) {
									void terminal.typing.run(() => resendPrompt(typingTarget(terminal), resend.prompt, resend.model, typing.readModel)).then(
										({ outcome, taken }) => send(socket, { type: "resent", outcome, taken, model: resend.model, reason: resend.reason }),
										(error) => console.error("[verterm] could not send the prompt again:", error),
									);
								}
								// A stop that nobody read: forget the prompt it was going to send again.
								if (!delivered && answer.resend) terminal.resent.current = null;
							});
						} else if (event.type === "turn") {
							// Claude Code took a prompt (src/bun/claude-typing.ts waits for this after Enter).
							terminal.turnStartedAt = Date.now();
						} else if (event.type === "agent") {
							const previous = terminal.status.agentState;
							const state: AgentState | null = event.state === "exit" ? null : { agent: event.agent, state: event.state, since: Date.now() };
							// The same state again: keep its line until the new read replaces it, instead of blinking.
							if (state && previous?.agent === state.agent && previous.state === state.state) {
								state.detail = previous.detail;
								state.asking = previous.asking;
							}
							// The transcript is <session id>.jsonl; without a path, the session is the one reported before.
							if (state) state.sessionId = sessionFromTranscript(event.transcript) ?? (previous?.agent === state.agent ? (previous.sessionId ?? null) : null);
							terminal.status.agentState = state;
							terminal.agentStateAt = Date.now();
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
			let parsed: Unchecked<TerminalClientMessage>;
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
			} else if (parsed.type === "smoke-backlog" && smoke) {
				// Smoke runs: stand in for a view that stopped reading, with a small limit.
				socket.data.held = parsed.hold === true;
				socket.data.backlogLimit = parsed.hold === true && typeof parsed.limit === "number" ? Math.max(0, parsed.limit) : MAX_BACKLOG_BYTES;
				flush(socket);
			} else if (parsed.type === "dispatch" && typeof parsed.id === "number") {
				const { id } = parsed;
				const terminal = terminals.get(socket);
				const context = TASK_CONTEXTS.includes(parsed.context as TaskContext) ? (parsed.context as TaskContext) : null;
				const model = TASK_MODELS.includes(parsed.model as TaskModel) ? (parsed.model as TaskModel) : null;
				// Always answered: the queue waits for it and would hang otherwise.
				if (!terminal || !context || !model || typeof parsed.prompt !== "string") {
					send(socket, { type: "dispatched", id, switched: false, started: false, error: "タスクを受け付けられませんでした（シェルがまだ起動していないか、依頼の形が違います）" });
					return;
				}
				const prompt = parsed.prompt;
				void terminal.typing.run(() => dispatchTask(typingTarget(terminal), { context, model, prompt }, typing.readModel)).then(
					({ switched, started }) => send(socket, { type: "dispatched", id, switched, started }),
					(error) => send(socket, { type: "dispatched", id, switched: false, started: false, error: error instanceof Error ? error.message : String(error) }),
				);
			}
		},
		drain(socket) {
			flush(socket);
		},
		close(socket) {
			socket.data.closed = true;
			socket.data.backlog = [];
			socket.data.backlogBytes = 0;
			socket.data.droppedBytes = 0;
			socket.data.session?.kill();
			untrack(socket);
		},
	};
}
