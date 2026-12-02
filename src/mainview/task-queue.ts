// A queue of tasks for the Claude Code session in one terminal (Issue #34).
//
// Tasks are judged when they are added (src/bun/task-judge.ts: what to do
// with the conversation, a review skill) and sent one at a time: each time
// the agent's hook reports that its turn ended, the next task is typed into
// the terminal. Before a task the queue may type /compact or /clear. The
// queue does not choose or switch the model: lca (local-coding-agent) does.
//
// Typing into the terminal is the only way in (Claude Code has no documented
// socket or CLI to hand a session a prompt), so every step is checked against
// what Claude Code reports, and the queue stops (and says why) when a check
// fails. The typing itself is done next to the PTY (src/bun/claude-typing.ts),
// whose timers keep running while this window is hidden. POSIX only: the
// hooks it reads are (docs/platforms.md).

import type { AgentState, TaskContext, TaskVerdict, TerminalStatus, VertermConfig } from "../shared/config";
import { skillCommand, TASK_CONTEXTS } from "../shared/config";
import { api } from "./api";
import { composing } from "./ime";
import { h, iconButton } from "./dom";
import { icons } from "./icons";

export const CONTEXT_NAMES: Record<TaskContext, string> = { continue: "続ける", compact: "圧縮", clear: "クリア" };

export interface QueuedTask {
	id: number;
	text: string;
	state: "judging" | "ready";
	verdict: TaskVerdict;
}

/** The text sent for a task: a skill takes it as its argument. */
export function promptFor(task: Pick<QueuedTask, "text" | "verdict">): string {
	const { skill } = task.verdict;
	return skill ? `${skill} ${task.text}` : task.text;
}

/** "圧縮", "続ける・/code-review". */
export function verdictLabel(verdict: TaskVerdict): string {
	return [CONTEXT_NAMES[verdict.context], verdict.skill].filter(Boolean).join("・");
}

/** What the queue needs of its terminal. */
export interface QueueTerminal {
	el: HTMLElement;
	/**
	 * Have verTerm type a task (src/bun/claude-typing.ts): /compact or /clear, then the text.
	 * Rejects with what to tell the user.
	 */
	dispatch(steps: { context: TaskContext; prompt: string }): Promise<{ started: boolean }>;
	status: TerminalStatus | null;
	/** Tell the user, through the app's notifications. */
	notify(body: string): void;
}

export class TaskQueue {
	tasks: QueuedTask[] = [];
	paused = false;
	/** Why the queue stopped by itself, shown until the user resumes. */
	problem: string | null = null;
	private nextId = 1;
	/** A task is being sent (the steps before it included). */
	private sending = false;
	/** Sent; the agent has not yet reported it started on it. */
	private awaitingStart = false;
	private awaitingTimer: ReturnType<typeof setTimeout> | undefined;
	/** A turn was reported running while a task was being typed (its start, already seen). */
	private ranWhileSending = false;
	/** The last prompt sent (what the next task's "previous" is, once the queue is empty). */
	private lastSent = "";
	private lastState: AgentState | null = null;
	readonly panel: TaskQueuePanel;

	constructor(
		readonly terminal: QueueTerminal,
		readonly config: () => VertermConfig,
	) {
		this.panel = new TaskQueuePanel(this);
	}

	/** On Claude Code in this terminal, with the queue turned on. */
	available(): boolean {
		return this.config().queue.enabled;
	}

	private defaultVerdict(reason: string, hasPrevious: boolean): TaskVerdict {
		// "continue" also for the first task: the conversation already in the session is not the queue's to throw away.
		return { context: "continue", skill: null, reasons: { context: hasPrevious ? reason : "最初のタスク（今の会話を残す）", skill: reason } };
	}

	add(text: string) {
		const trimmed = text.trim();
		if (!trimmed) return;
		const previous = this.tasks.at(-1)?.text ?? this.lastSent;
		const task: QueuedTask = { id: this.nextId++, text: trimmed, state: "judging", verdict: this.defaultVerdict("判定中", previous !== "") };
		this.tasks.push(task);
		this.changed();
		void this.judge(task, previous);
	}

	private async judge(task: QueuedTask, previous: string) {
		if (!this.config().queue.autoJudge) {
			task.verdict = this.defaultVerdict("自動判定はオフ", previous !== "");
		} else {
			try {
				task.verdict = await api.judgeTask(task.text, previous);
			} catch (error) {
				task.verdict = this.defaultVerdict(`判定に失敗: ${error instanceof Error ? error.message : String(error)}`, previous !== "");
			}
		}
		task.state = "ready";
		this.changed();
		this.pump();
	}

	edit(id: number, text: string) {
		const task = this.tasks.find((each) => each.id === id);
		if (!task || !text.trim() || text.trim() === task.text) return;
		task.text = text.trim();
		task.state = "judging";
		this.changed();
		const index = this.tasks.indexOf(task);
		void this.judge(task, this.tasks[index - 1]?.text ?? this.lastSent);
	}

	/** The user corrects the judge: a context or a skill (null for none). */
	override(id: number, change: Partial<Pick<TaskVerdict, "context" | "skill">>) {
		const task = this.tasks.find((each) => each.id === id);
		if (!task) return;
		task.verdict = { ...task.verdict, ...change, reasons: { ...task.verdict.reasons, ...Object.fromEntries(Object.keys(change).map((key) => [key, "手で変更"])) } };
		this.changed();
	}

	remove(id: number) {
		this.tasks = this.tasks.filter((task) => task.id !== id);
		this.changed();
		this.pump();
	}

	move(id: number, step: -1 | 1) {
		const at = this.tasks.findIndex((task) => task.id === id);
		const to = at + step;
		if (at < 0 || to < 0 || to >= this.tasks.length) return;
		[this.tasks[at], this.tasks[to]] = [this.tasks[to]!, this.tasks[at]!];
		this.changed();
	}

	setPaused(paused: boolean) {
		this.paused = paused;
		if (!paused) this.problem = null;
		this.changed();
		this.pump();
	}

	/** The terminal's status arrived: an agent state that ends a turn may let the next task go. */
	onStatus(status: TerminalStatus) {
		const state = status.agentState;
		const before = this.lastState;
		this.lastState = state;
		if (state?.state === "running") {
			if (this.sending) this.ranWhileSending = true;
			this.awaitingStart = false;
			clearTimeout(this.awaitingTimer);
		}
		// A new turn end, or the same "waiting" once its transcript line arrived.
		if (state && state.state !== "running" && (state.since !== before?.since || state.detail !== before?.detail)) this.pump();
		if (this.panel.open) this.panel.draw();
	}

	/**
	 * Claude Code in this terminal is at its prompt, waiting for the next one.
	 * "done" (its Stop hook) is that. "waiting" may also be a permission prompt,
	 * which typing into could answer: it counts only once the transcript has
	 * been read (detail set) and shows no question.
	 */
	private ready(): boolean {
		const status = this.terminal.status;
		const state = status?.agentState;
		if (!status || !state || (status.agent !== "claude" && state.agent !== "claude")) return false;
		if (state.state === "done") return !state.asking;
		return state.state === "waiting" && state.detail != null && state.asking !== true;
	}

	/** Why nothing is being sent, when it is not obvious (no agent state: the hooks are not registered). */
	blocker(): string | null {
		if (this.tasks.length === 0 || this.paused) return null;
		const state = this.terminal.status?.agentState;
		if (!state) return "Claude Code からの状態の報告を待っています。届かないときは、設定のエージェントにある「Claude Code の状態」を登録してください。";
		if (state.asking) return "Claude Code が許可を待っています。答えると続きを送ります";
		return null;
	}

	private pump() {
		if (this.sending || this.awaitingStart || this.paused || !this.available() || !this.ready()) return;
		const next = this.tasks.find((task) => task.state === "ready");
		// The first task in line is still being judged: wait for it, the order is the user's.
		if (!next || this.tasks[0] !== next) return;
		this.sending = true;
		this.ranWhileSending = false;
		let started = false;
		this.dispatch(next)
			.then(
				(result) => {
					// The turn's start was seen (reported by the typing, or as a status meanwhile): its end may even have come.
					started = result.started || this.ranWhileSending;
					this.tasks = this.tasks.filter((task) => task !== next);
					this.lastSent = next.text;
					if (started) return;
					this.awaitingStart = true;
					// A turn that never reports starting (a hook missing) must not hold the queue forever.
					this.awaitingTimer = setTimeout(() => {
						this.awaitingStart = false;
						this.pump();
					}, 20_000);
				},
				(error) => this.stop(error instanceof Error ? error.message : String(error)),
			)
			.finally(() => {
				this.sending = false;
				this.changed();
				// A turn that started and ended while the task was being typed is not reported again.
				if (started) this.pump();
			});
	}

	private stop(problem: string) {
		this.paused = true;
		this.problem = problem;
		this.terminal.notify(`タスクのキューを止めました: ${problem}`);
		this.changed();
	}

	private dispatch(task: QueuedTask): Promise<{ started: boolean }> {
		return this.terminal.dispatch({ context: task.verdict.context, prompt: promptFor(task) });
	}

	private changed() {
		this.panel.draw();
	}
}

/** The queue's panel, over the bottom of the terminal: the tasks, a box to add one, pause and resume. */
export class TaskQueuePanel {
	readonly el: HTMLElement;
	private readonly list: HTMLElement;
	private readonly box: HTMLTextAreaElement;
	private readonly pauseButton: HTMLButtonElement;
	private readonly note: HTMLElement;

	constructor(private readonly queue: TaskQueue) {
		this.list = h("ol.queue-list", { "aria-label": "タスク" });
		this.box = h("textarea.queue-input", {
			rows: "2",
			placeholder: "タスクを書いて ⌘Enter（Ctrl+Enter）で積む",
			"aria-label": "積むタスク",
			spellcheck: "false",
		});
		this.box.addEventListener("keydown", (event) => {
			event.stopPropagation(); // the terminal's shortcuts stay out of the box
			if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !composing(event)) {
				event.preventDefault();
				this.submit();
			} else if (event.key === "Escape") {
				this.hide();
			}
		});
		this.pauseButton = iconButton(icons.pause, "一時停止", () => queue.setPaused(!queue.paused), { className: "queue-pause" });
		this.note = h("p.queue-note");
		this.el = h(
			"section.queue-panel",
			{ "aria-label": "タスクのキュー", hidden: true },
			h(
				"header.queue-head",
				null,
				h("span.queue-title", null, "タスクのキュー"),
				h("span.spacer"),
				this.pauseButton,
				iconButton(icons.close, "閉じる", () => this.hide()),
			),
			this.note,
			this.list,
			h("div.queue-add", null, this.box, h("button.text-btn", { onClick: () => this.submit() }, "積む")),
		);
		this.el.addEventListener("keydown", (event) => event.stopPropagation());
	}

	get open() {
		return !this.el.hidden;
	}

	toggle() {
		if (this.open) this.hide();
		else {
			this.el.hidden = false;
			this.draw();
			this.box.focus();
		}
	}

	hide() {
		this.el.hidden = true;
	}

	private submit() {
		this.queue.add(this.box.value);
		this.box.value = "";
		this.box.focus();
	}

	draw() {
		const { queue } = this;
		this.pauseButton.innerHTML = queue.paused ? icons.play : icons.pause;
		this.pauseButton.title = queue.paused ? "再開" : "一時停止";
		this.pauseButton.setAttribute("aria-pressed", String(queue.paused));
		this.note.textContent = queue.problem ?? (queue.paused ? "一時停止中" : queue.tasks.length === 0 ? "Claude Code のターンが終わるたびに、次のタスクを送ります" : (queue.blocker() ?? ""));
		this.note.classList.toggle("problem", queue.problem !== null);
		this.el.classList.toggle("has-tasks", queue.tasks.length > 0);
		this.list.replaceChildren(...queue.tasks.map((task, index) => this.row(task, index)));
	}

	private select<T extends string>(label: string, values: readonly T[], names: (value: T) => string, current: T, set: (value: T) => void) {
		const select = h("select.queue-select", { "aria-label": label });
		for (const value of values) select.append(h("option", { value, ...(value === current ? { selected: true } : {}) }, names(value)));
		select.addEventListener("change", () => set(select.value as T));
		return select;
	}

	private row(task: QueuedTask, index: number): HTMLElement {
		const { queue } = this;
		const skills = queue.config().queue.skills.map(skillCommand);
		const { verdict } = task;
		const reasons = [`文脈: ${verdict.reasons.context}`, verdict.skill ? `スキル: ${verdict.reasons.skill}` : ""].filter(Boolean).join("\n");
		const text = h("div.queue-text", { title: "ダブルクリックで直す" }, task.text);
		text.addEventListener("dblclick", () => {
			const box = h("textarea.queue-input", { rows: "3", "aria-label": "タスクを直す" });
			box.value = task.text;
			const done = (keep: boolean) => {
				if (keep) queue.edit(task.id, box.value);
				else this.draw();
			};
			box.addEventListener("keydown", (event) => {
				event.stopPropagation();
				if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !composing(event)) done(true);
				else if (event.key === "Escape") done(false);
			});
			box.addEventListener("blur", () => done(true));
			text.replaceWith(box);
			box.focus();
		});
		return h(
			`li.queue-task${task.state === "judging" ? ".judging" : ""}`,
			{ "data-task": String(task.id) },
			h(
				"div.queue-task-head",
				null,
				h("span.queue-badge", { title: reasons }, task.state === "judging" ? "判定中…" : verdictLabel(verdict)),
				h("span.spacer"),
				iconButton(icons.chevron, "上へ", () => queue.move(task.id, -1), { className: "queue-up", attrs: index === 0 ? { disabled: true } : {} }),
				iconButton(icons.chevron, "下へ", () => queue.move(task.id, 1), { className: "queue-down", attrs: index === queue.tasks.length - 1 ? { disabled: true } : {} }),
				iconButton(icons.close, "消す", () => queue.remove(task.id), { className: "queue-remove" }),
			),
			text,
			h(
				"div.queue-verdict",
				null,
				this.select("文脈", TASK_CONTEXTS, (context) => CONTEXT_NAMES[context], verdict.context, (context) => queue.override(task.id, { context })),
				this.select("スキル", ["", ...skills], (skill) => skill || "スキルなし", verdict.skill ?? "", (skill) => queue.override(task.id, { skill: skill || null })),
			),
		);
	}
}
