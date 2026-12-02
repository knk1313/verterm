// Typing into Claude Code on the user's behalf (Issue #60): the task queue's
// tasks (src/mainview/task-queue.ts).
//
// This runs here, next to the PTY, and not in the view: the view's timers are
// slowed down or stopped while its window is hidden or in the background,
// which left a task half-sent (/compact typed, the text never) until the
// user came back. Here every step waits on what the terminal and Claude Code
// report (output going quiet, the agent's hook), not on a fixed delay, and
// Enter is pressed again when Claude Code did not take it.
// POSIX only, like the hooks it reads (docs/platforms.md).

import type { TaskContext } from "../shared/config";

/** What typing needs of one terminal. */
export interface TypingTarget {
	write(data: string): void;
	/** When the PTY last printed anything (ms since epoch). */
	lastOutputAt(): number;
	/** The program asked for bracketed paste (DECSET 2004). */
	bracketedPaste(): boolean;
	/** Claude Code is still running in the terminal (typing into a shell would run the text). */
	claudeHere(): boolean;
	/** When the agent's hook last reported a turn starting; null when its hooks have never reported. */
	turnStartedAt(): number | null;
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

/** One terminal's typing, one piece at a time: two tasks never interleave. */
export class TypingLine {
	private last: Promise<unknown> = Promise.resolve();

	/** Run `work` once what was queued before it has finished (or failed). */
	run<T>(work: () => Promise<T>): Promise<T> {
		const next = this.last.then(work, work);
		this.last = next.catch(() => {});
		return next;
	}
}

export interface TypingTimes {
	/** Output quiet this long: Claude Code has finished drawing (a slash command, a paste). */
	quietMs: number;
	/** How long Claude Code may take to report the turn after Enter, before Enter is pressed again. */
	takenMs: number;
	/** Enter is pressed at most this many times for one prompt. */
	enters: number;
}

export const TYPING_TIMES: TypingTimes = { quietMs: 2_500, takenMs: 3_000, enters: 3 };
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

/** One task of the queue: what to do with the conversation, and the text. */
export interface TaskSteps {
	context: TaskContext;
	prompt: string;
}

/** The tab was closed half-way through a task. */
const closedError = () => new Error("タブが閉じられたため、タスクを送るのをやめました");

/**
 * Type one task. Throws, with what to tell the user, when it cannot be typed.
 * `started`: Claude Code's hook reported the turn starting (the queue need not wait for it).
 */
export async function dispatchTask(target: TypingTarget, steps: TaskSteps, times = TYPING_TIMES): Promise<{ started: boolean }> {
	if (!target.claudeHere()) throw new Error("Claude Code が終わっていたため、タスクを送りませんでした");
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
	}
	if (target.closed()) throw closedError();
	const started = await submit(target, steps.prompt, times);
	return { started };
}

/**
 * Smoke runs: each way through, on a made-up terminal that records what is
 * typed (no Claude Code there). Times are short; nothing here waits on output.
 */
export async function typingScenarios() {
	const times: TypingTimes = { quietMs: 50, takenMs: 300, enters: 3 };
	const fake = (options: { claude?: boolean; bracketed?: boolean; hooks?: "none" | "deaf" | "taken" } = {}) => {
		const written: string[] = [];
		let started: number | null = options.hooks === "none" || options.hooks === undefined ? null : 1;
		let output = 0;
		const target: TypingTarget = {
			write: (data) => {
				written.push(data);
				// Echoed at once.
				output = Date.now();
				// Claude Code reports the turn as soon as Enter reaches it.
				if (data === "\r" && options.hooks === "taken") started = Date.now();
			},
			lastOutputAt: () => output,
			bracketedPaste: () => options.bracketed ?? false,
			claudeHere: () => options.claude ?? true,
			turnStartedAt: () => started,
			closed: () => false,
		};
		return { written, target };
	};
	const failure = (run: Promise<unknown>) => run.then(() => null, (error: Error) => error.message);

	const deaf = fake({ hooks: "deaf" });
	const task = fake({ hooks: "taken" });
	const bracketed = fake({ bracketed: true, hooks: "taken" });
	const plain = fake({});
	const paste = new BracketedPasteWatch();
	const pasteModes: boolean[] = [];
	for (const chunk of ["abc\x1b[?20", "04h def", "\x1b[?2004l\x1b[?2004h", "\x1b[?2004", "l", "\x1b[?1049;2004h", "\x1bc", "\x1b[?2004;1h\x1b[?1049l", "\x1b[!p"]) {
		paste.feed(new TextEncoder().encode(chunk));
		pasteModes.push(paste.on);
	}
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
	const cleared = fake({});
	const taskGone = fake({ claude: false });
	return {
		pasteModes,
		order,
		enterNotTaken: { taken: await submit(deaf.target, "本文", times), written: deaf.written },
		task: { result: await dispatchTask(task.target, { context: "compact", prompt: "タスク" }, times), written: task.written },
		taskBracketed: { result: await dispatchTask(bracketed.target, { context: "continue", prompt: "一行目\n二行目" }, times), written: bracketed.written },
		taskNoHooks: { result: await dispatchTask(plain.target, { context: "continue", prompt: "タスク" }, times), written: plain.written },
		taskCleared: { result: await dispatchTask(cleared.target, { context: "clear", prompt: "タスク" }, times), written: cleared.written },
		taskGone: { error: await failure(dispatchTask(taskGone.target, { context: "clear", prompt: "タスク" }, times)), written: taskGone.written },
	};
}
