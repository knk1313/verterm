// Typing into Claude Code on the user's behalf (Issue #60): a prompt the
// prompt hook stopped to switch the model first (src/bun/direct-prompt.ts),
// and the task queue's tasks (src/mainview/task-queue.ts).
//
// This runs here, next to the PTY, and not in the view: the view's timers are
// slowed down or stopped while its window is hidden or in the background,
// which left a prompt half-sent (/model typed, the text never) until the
// user came back. Here every step waits on what the terminal and Claude Code
// report (output going quiet, the status line, the agent's hook), not on a
// fixed delay, and Enter is pressed again when Claude Code did not take it.
// POSIX only, like the hooks and the status line it reads (docs/platforms.md).

import type { ClaudeModelReport, TaskContext, TaskModel } from "../shared/config";
import { isModel, MODEL_NAMES } from "../shared/direct-prompt";

/** What typing needs of one terminal. */
export interface TypingTarget {
	write(data: string): void;
	/** When the PTY last printed anything (ms since epoch). */
	lastOutputAt(): number;
	/** The program asked for bracketed paste (DECSET 2004). */
	bracketedPaste(): boolean;
	/** Claude Code is still running in the terminal (typing into a shell would run the text). */
	claudeHere(): boolean;
	cwd(): string | null;
	sessionId(): string | null;
	/** When the agent's hook last reported a turn starting; null when its hooks have never reported. */
	turnStartedAt(): number | null;
	/** Tell the prompt hook that this text, about to be typed, is judged already (src/bun/direct-prompt.ts). */
	markJudged(prompt: string): void;
	closed(): boolean;
}

/** DECSET / DECRST of private modes (any list of them), RIS and DECSTR (both reset the modes). */
const MODE_CHANGES = /\x1b\[\?([\d;]*)([hl])|\x1bc|\x1b\[!p/g;
/** Long enough for any mode change worth keeping across two reads. */
const TAIL_BYTES = 64;

/**
 * Follows bracketed paste (private mode 2004) in a program's output: the last
 * change wins. The end of each chunk is kept, so a sequence split across two
 * reads of the PTY is still seen (one seen twice changes nothing).
 */
export class BracketedPasteWatch {
	on = false;
	private tail = new Uint8Array(0);

	feed(chunk: Uint8Array) {
		const seen = new Uint8Array(this.tail.length + chunk.length);
		seen.set(this.tail);
		seen.set(chunk, this.tail.length);
		// Escape sequences are ASCII: latin1 keeps every byte as one character.
		for (const match of Buffer.from(seen.buffer, seen.byteOffset, seen.byteLength).toString("latin1").matchAll(MODE_CHANGES)) {
			if (match[2] === undefined) this.on = false;
			else if (match[1]!.split(";").includes("2004")) this.on = match[2] === "h";
		}
		this.tail = seen.slice(Math.max(0, seen.length - TAIL_BYTES));
	}
}

/** One terminal's typing, one piece at a time: a task and a prompt sent again never interleave. */
export class TypingLine {
	private last: Promise<unknown> = Promise.resolve();

	/** Run `work` once what was queued before it has finished (or failed). */
	run<T>(work: () => Promise<T>): Promise<T> {
		const next = this.last.then(work, work);
		this.last = next.catch(() => {});
		return next;
	}
}

/** Claude Code's status line: the newest report for the session (or the folder) written after `since`. */
export type ModelReader = (cwd: string, since: number, session: string | null) => Promise<ClaudeModelReport | null>;

export interface TypingTimes {
	/** Output quiet this long: Claude Code has finished drawing (a slash command, a paste). */
	quietMs: number;
	/** How long Claude Code may take to confirm a /model on its status line. */
	confirmMs: number;
	/** How long Claude Code may take to report the turn after Enter, before Enter is pressed again. */
	takenMs: number;
	/** Enter is pressed at most this many times for one prompt. */
	enters: number;
}

export const TYPING_TIMES: TypingTimes = { quietMs: 2_500, confirmMs: 15_000, takenMs: 3_000, enters: 3 };
/** A paste is drawn once the output has been quiet this long. */
const PASTE_QUIET_MS = 300;
/** /compact summarises the conversation, which can take a while; /clear is quick. */
const COMPACT_MAX_MS = 180_000;
const CLEAR_MAX_MS = 10_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait until the terminal has printed nothing for `quietMs`, or `max` ms have passed. */
export async function waitQuiet(target: TypingTarget, max: number, quietMs: number) {
	const end = Date.now() + max;
	while (Date.now() < end && !target.closed()) {
		if (Date.now() - target.lastOutputAt() >= quietMs) return;
		await sleep(100);
	}
}

/**
 * Wait until the terminal has drawn what was just typed: output after `since`, then quiet for
 * `quietMs`. Gives up after `max` (a program that echoes nothing).
 */
async function waitDrawn(target: TypingTarget, since: number, max: number, quietMs: number) {
	const end = Date.now() + max;
	while (Date.now() < end && !target.closed()) {
		if (target.lastOutputAt() >= since && Date.now() - target.lastOutputAt() >= quietMs) return;
		await sleep(50);
	}
}

/** Type `/model` and wait for the status line to report it. False when it could not be confirmed. */
export async function switchModel(target: TypingTarget, model: TaskModel, session: string | null, readModel: ModelReader, times = TYPING_TIMES): Promise<boolean> {
	const cwd = target.cwd();
	const since = Date.now();
	if (target.closed()) return false;
	target.write(`/model ${model}\r`);
	if (!cwd) return false;
	const deadline = since + times.confirmMs;
	while (Date.now() < deadline && !target.closed()) {
		await sleep(500);
		const report = await readModel(cwd, since, session).catch(() => null);
		if (report?.id && isModel(report, model)) return true;
	}
	return false;
}

/**
 * Type a prompt as a paste (so its line breaks do not send it early) and press
 * Enter. True once Claude Code's hook reports taking it (OSC verterm-turn).
 * Enter is pressed again when no report comes: Claude Code can still be busy
 * with the paste, and takes the Enter as part of it or drops it.
 */
export async function submit(target: TypingTarget, text: string, times = TYPING_TIMES): Promise<boolean> {
	const before = Date.now();
	if (target.closed()) return false;
	target.write(target.bracketedPaste() ? `\x1b[200~${text}\x1b[201~` : text);
	// The output before the paste does not count: wait for the paste itself to be drawn.
	await waitDrawn(target, before, 2_000, PASTE_QUIET_MS);
	// Claude Code is here only as far as its hooks report (claudeHere), and the hook script verTerm
	// installs at launch reports each prompt it takes: no report means the Enter was not taken.
	for (let enter = 0; enter < times.enters; enter++) {
		// Gone meanwhile (the first Enter may have ended it): another Enter would go to the shell.
		if (target.closed() || (enter > 0 && !target.claudeHere())) return false;
		target.write("\r");
		const end = Date.now() + times.takenMs;
		while (Date.now() < end) {
			await sleep(100);
			if ((target.turnStartedAt() ?? 0) >= before) return true;
		}
	}
	return false;
}

/** How the switch went ("gone": nothing typed), and whether Claude Code reported taking the text. */
export interface ResendOutcome {
	outcome: "switched" | "unconfirmed" | "gone";
	taken: boolean;
}

/**
 * A prompt the hook stopped: Claude Code puts it back in its input box. Clear
 * the box, switch, and send the same text again. The text is sent whatever
 * happens to the switch, so what the user typed is never lost.
 */
export async function resendPrompt(target: TypingTarget, prompt: string, model: TaskModel, readModel: ModelReader, times = TYPING_TIMES): Promise<ResendOutcome> {
	// Claude Code redraws the stopped prompt into its box first.
	await waitQuiet(target, 5_000, times.quietMs);
	if (!target.claudeHere() || target.closed()) return { outcome: "gone", taken: false };
	// Ctrl+U clears one line of the box at a time (a pasted block counts as one).
	target.write("\x15".repeat(prompt.split("\n").length + 2));
	await sleep(200);
	const typedAt = Date.now();
	const switched = await switchModel(target, model, target.sessionId(), readModel, times);
	// /model prints its answer: let it finish before the text goes in.
	await waitDrawn(target, typedAt, 3_000, PASTE_QUIET_MS);
	if (target.closed()) return { outcome: "gone", taken: false };
	const taken = await submit(target, prompt, times);
	return { outcome: switched ? "switched" : "unconfirmed", taken };
}

/** One task of the queue: what to do with the conversation, the model to run it on, and the text. */
export interface TaskSteps {
	context: TaskContext;
	model: TaskModel;
	prompt: string;
}

/** The tab was closed half-way through a task. */
const closedError = () => new Error("タブが閉じられたため、タスクを送るのをやめました");

/**
 * Type one task. Throws, with what to tell the user, when the model could not be confirmed.
 * `started`: Claude Code's hook reported the turn starting (the queue need not wait for it).
 */
export async function dispatchTask(target: TypingTarget, steps: TaskSteps, readModel: ModelReader, times = TYPING_TIMES): Promise<{ switched: boolean; started: boolean }> {
	if (!target.claudeHere()) throw new Error("Claude Code が終わっていたため、タスクを送りませんでした");
	// A /clear starts a new session: its id is not known until its hook reports.
	let session = target.sessionId();
	if (steps.context === "compact") {
		target.write("/compact\r");
		await sleep(500);
		await waitQuiet(target, COMPACT_MAX_MS, times.quietMs);
		if (target.closed()) throw closedError();
	} else if (steps.context === "clear") {
		target.write("/clear\r");
		await sleep(500);
		await waitQuiet(target, CLEAR_MAX_MS, times.quietMs);
		if (target.closed()) throw closedError();
		session = null;
	}
	const cwd = target.cwd();
	if (!cwd) throw new Error("ターミナルのフォルダーが分からないため、モデルを確かめられません");
	// On it already (the status line's last report, after whatever ran before: a prompt sent again
	// on another model included): no /model, which would also break the prompt cache's run.
	// Only with the session known: by folder, another Claude Code there could answer for this one.
	const current = session ? await readModel(cwd, 0, session).catch(() => null) : null;
	let switched = false;
	if (!(current?.id && isModel(current, steps.model))) {
		const typedAt = Date.now();
		if (!(await switchModel(target, steps.model, session, readModel, times))) {
			throw new Error(`モデルが ${MODEL_NAMES[steps.model]} に切り替わったことを、ステータスラインで確かめられませんでした（使用量のパネルの「使用率を表示する」で登録します）`);
		}
		switched = true;
		await waitDrawn(target, typedAt, 3_000, PASTE_QUIET_MS);
	}
	if (target.closed()) throw closedError();
	// Judged already: "直接の入力もモデルを選ぶ" must not judge it again and undo the queue's choice.
	// Marked now, not before /compact (which can outlast the mark).
	target.markJudged(steps.prompt);
	const started = await submit(target, steps.prompt, times);
	return { switched, started };
}

/**
 * Smoke runs: each way through, on a made-up terminal that records what is
 * typed (no Claude Code there). Times are short; nothing here waits on output.
 */
export async function typingScenarios() {
	const times: TypingTimes = { quietMs: 50, confirmMs: 600, takenMs: 300, enters: 3 };
	// `model`: what the status line reports at first, and then after each /model (null: it reports nothing).
	const fake = (options: { claude?: boolean; bracketed?: boolean; hooks?: "none" | "deaf" | "taken"; model?: TaskModel | null } = {}) => {
		const written: string[] = [];
		let model = options.model === undefined ? "sonnet" : options.model;
		let started: number | null = options.hooks === "none" || options.hooks === undefined ? null : 1;
		let output = 0;
		const target: TypingTarget = {
			write: (data) => {
				written.push(data);
				const switched = /^\/model (\w+)\r$/.exec(data)?.[1];
				if (switched && model !== null) model = switched as TaskModel;
				// Echoed at once.
				output = Date.now();
				// Claude Code reports the turn as soon as Enter reaches it.
				if (data === "\r" && options.hooks === "taken") started = Date.now();
			},
			lastOutputAt: () => output,
			bracketedPaste: () => options.bracketed ?? false,
			claudeHere: () => options.claude ?? true,
			cwd: () => "/smoke",
			sessionId: () => "smoke-session",
			turnStartedAt: () => started,
			markJudged: (prompt) => written.push(`judged:${prompt}`),
			closed: () => false,
		};
		const reader: ModelReader = async () => (model === null ? null : { id: `claude-${model}-5-5`, displayName: null, sessionId: null, at: Date.now() });
		return { written, target, reader };
	};
	const failure = (run: Promise<unknown>) => run.then(() => null, (error: Error) => error.message);

	const gone = fake({ claude: false });
	const unconfirmed = fake({ model: null });
	const bracketed = fake({ bracketed: true, hooks: "taken" });
	const deaf = fake({ hooks: "deaf" });
	const task = fake({ hooks: "taken" });
	const paste = new BracketedPasteWatch();
	const pasteModes: boolean[] = [];
	for (const chunk of ["abc\x1b[?20", "04h def", "\x1b[?2004l\x1b[?2004h", "\x1b[?2004", "l", "\x1b[?1049;2004h", "\x1bc", "\x1b[?2004;1h\x1b[?1049l", "\x1b[!p"]) {
		paste.feed(new TextEncoder().encode(chunk));
		pasteModes.push(paste.on);
	}
	const kept = fake({ model: "opus" });
	// Two pieces of typing at once on one line: the second starts only once the first is done (even a failed one).
	const line = new TypingLine();
	const order: string[] = [];
	const piece = (name: string, fail = false) => async () => {
		order.push(`${name}:start`);
		await sleep(50);
		order.push(`${name}:end`);
		if (fail) throw new Error(name);
	};
	await Promise.all([line.run(piece("a", true)).catch(() => {}), line.run(piece("b")), line.run(piece("c"))]);
	const taskUnconfirmed = fake({ model: null });
	// After /clear the session is new and unknown: the status line's report is not trusted for it.
	const cleared = fake({ model: "opus" });
	const taskGone = fake({ claude: false });
	return {
		pasteModes,
		order,
		resendGone: { ...await resendPrompt(gone.target, "一行目", "sonnet", gone.reader, times), written: gone.written },
		resendUnconfirmed: { ...await resendPrompt(unconfirmed.target, "一行目\n二行目", "sonnet", unconfirmed.reader, times), written: unconfirmed.written },
		resendBracketed: { ...await resendPrompt(bracketed.target, "本文", "opus", bracketed.reader, times), written: bracketed.written },
		enterNotTaken: { taken: await submit(deaf.target, "本文", times), written: deaf.written },
		task: { result: await dispatchTask(task.target, { context: "compact", model: "opus", prompt: "タスク" }, task.reader, times), written: task.written },
		taskKeepsModel: { result: await dispatchTask(kept.target, { context: "continue", model: "opus", prompt: "タスク" }, kept.reader, times), written: kept.written },
		taskCleared: { result: await dispatchTask(cleared.target, { context: "clear", model: "opus", prompt: "タスク" }, cleared.reader, times), written: cleared.written },
		taskUnconfirmed: { error: await failure(dispatchTask(taskUnconfirmed.target, { context: "continue", model: "sonnet", prompt: "タスク" }, taskUnconfirmed.reader, times)), written: taskUnconfirmed.written },
		taskGone: { error: await failure(dispatchTask(taskGone.target, { context: "clear", model: "sonnet", prompt: "タスク" }, taskGone.reader, times)), written: taskGone.written },
	};
}
