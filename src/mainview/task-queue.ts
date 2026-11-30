// A queue of tasks for the Claude Code session in one terminal (Issue #34).
//
// Tasks are judged when they are added (src/bun/task-judge.ts: model, what to
// do with the conversation, a review skill) and sent one at a time: each time
// the agent's hook reports that its turn ended, the next task is typed into
// the terminal. Before a task the queue may type /compact or /clear, then
// `/model <alias>`, and goes on only once Claude Code's status line confirms
// the model. When the queue runs dry it switches back to the default model,
// because /model is also saved as the default for new sessions.
//
// Typing into the terminal is the only way in (Claude Code has no documented
// socket or CLI to hand a session a prompt), so every step is checked against
// what Claude Code reports, and the queue stops (and says why) when a check
// fails. POSIX only: the hooks and status line it reads are (docs/platforms.md).

import type { AgentState, TaskContext, TaskModel, TaskVerdict, TerminalStatus, VertermConfig } from "../shared/config";
import { skillCommand, TASK_CONTEXTS, TASK_MODELS } from "../shared/config";
import { isModel } from "../shared/direct-prompt";
import { api } from "./api";
import { toast } from "./overlay";
import { h, iconButton } from "./dom";
import { icons } from "./icons";

/** Appended to a task judged "fable" that no skill takes (Issue #34): how to split the work among sub-agents. */
export const FABLE_SUFFIX = `このタスクは複雑なので、調査から実装、検証、報告まで自律的に進めてください。以下の手順に従ってください。

1. まず関連コードを読み、全体像と依存関係を把握したうえで、作業を独立した単位に分けてください。
2. 独立して進められ、結果の報告だけで引き継げる作業は、子エージェントに委任してください。委任時には、目的、調査済みの内容、参照すべきファイルを伝え、作業に応じてモデルを選んでください。
   - 広範囲の検索や関連ファイルの洗い出しには haiku
   - 範囲が明確な実装やテストの追加には sonnet
   - 設計判断を伴う実装やレビューには opus
3. 互いに依存しない作業は並行して進めてください。数回のツール呼び出しで済む作業は、自分で行ってください。
4. 子エージェントから報告を受けたら、根拠となるコードを自分で確認したうえで、結果を採用してください。
5. 最後に、リポジトリで定められている型チェックとテストを実行してください。変更した内容、確認できたこと、確認できなかったこととその理由を報告してください。`;

export const MODEL_NAMES: Record<TaskModel, string> = { sonnet: "Sonnet", opus: "Opus", fable: "Fable" };
export const CONTEXT_NAMES: Record<TaskContext, string> = { continue: "続ける", compact: "圧縮", clear: "クリア" };

/** How long Claude Code may take to confirm a /model on its status line. */
const MODEL_CONFIRM_MS = 15_000;
/** /compact summarises the conversation, which can take a while; /clear is quick. */
const COMPACT_MAX_MS = 180_000;
const QUIET_MS = 2_500;

export interface QueuedTask {
	id: number;
	text: string;
	state: "judging" | "ready";
	verdict: TaskVerdict;
}

/** The text sent for a task: a skill takes it as its argument; Fable without a skill gets the sub-agent instructions. */
export function promptFor(task: Pick<QueuedTask, "text" | "verdict">): string {
	const { skill, model } = task.verdict;
	if (skill) return `${skill} ${task.text}`;
	return model === "fable" ? `${task.text}\n\n${FABLE_SUFFIX}` : task.text;
}

/** "Sonnet・圧縮", "Fable＋子エージェント・クリア", "Opus・続ける・/code-review". */
export function verdictLabel(verdict: TaskVerdict): string {
	const model = verdict.model === "fable" && !verdict.skill ? `${MODEL_NAMES.fable}＋子エージェント` : MODEL_NAMES[verdict.model];
	return [model, CONTEXT_NAMES[verdict.context], verdict.skill].filter(Boolean).join("・");
}

export { isModel } from "../shared/direct-prompt";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What the queue needs of its terminal. */
export interface QueueTerminal {
	el: HTMLElement;
	send(text: string): void;
	/** Type text as a paste (bracketed when the program asked for it), so its line breaks do not send it early. */
	paste(text: string): void;
	output(): string;
	status: TerminalStatus | null;
	/** Tell the user, through the app's notifications. */
	notify(body: string): void;
	/** Tell verTerm's prompt hook that this text, about to be typed, is already judged (src/bun/direct-prompt.ts). */
	markJudged?(text: string): void;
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
	/** The last prompt sent (what the next task's "previous" is, once the queue is empty). */
	private lastSent = "";
	/** The model the queue last switched the session to, if it did. */
	private switchedTo: TaskModel | null = null;
	/** The queue itself switched the model (a prompt typed by hand does not make it switch back). */
	private queueSwitched = false;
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
		const model = this.config().queue.defaultModel;
		// "continue" also for the first task: the conversation already in the session is not the queue's to throw away.
		return { model, context: "continue", skill: null, reasons: { model: reason, context: hasPrevious ? reason : "最初のタスク（今の会話を残す）", skill: reason } };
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

	/** The user corrects the judge: a model, a context or a skill (null for none). */
	override(id: number, change: Partial<Pick<TaskVerdict, "model" | "context" | "skill">>) {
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
		if (!next || this.tasks[0] !== next) {
			if (this.tasks.length === 0) void this.restoreModel();
			return;
		}
		this.sending = true;
		this.dispatch(next)
			.then(
				() => {
					this.tasks = this.tasks.filter((task) => task !== next);
					this.lastSent = next.text;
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
			});
	}

	private stop(problem: string) {
		this.paused = true;
		this.problem = problem;
		this.terminal.notify(`タスクのキューを止めました: ${problem}`);
		this.changed();
	}

	private async dispatch(task: QueuedTask) {
		const { verdict } = task;
		// A /clear starts a new session: its id is not known until its hook reports.
		let sessionId = this.terminal.status?.agentState?.sessionId ?? null;
		if (verdict.context === "compact") {
			this.terminal.send("/compact\r");
			await this.quiet(COMPACT_MAX_MS);
		} else if (verdict.context === "clear") {
			this.terminal.send("/clear\r");
			await this.quiet(10_000);
			sessionId = null;
		}
		// Only a /model the queue typed itself is undone when it is done, not one a typed prompt made.
		if (await this.switchModel(verdict.model, sessionId)) this.queueSwitched = true;
		// Judged already: "直接の入力もモデルを選ぶ" must not judge it again and undo the queue's choice.
		this.terminal.markJudged?.(promptFor(task));
		this.terminal.paste(promptFor(task));
		await sleep(150);
		this.terminal.send("\r");
	}

	/** Type `/model` and wait for the status line to report it (`force`: even if the queue switched to it last). */
	private async switchModel(model: TaskModel, sessionId: string | null, force = false): Promise<boolean> {
		// Already there (the previous task ran on it): no /model, which would also break the prompt cache's run.
		if (!force && this.switchedTo === model) return false;
		const cwd = this.terminal.status?.cwdPath;
		if (!cwd) throw new Error("ターミナルのフォルダーが分からないため、モデルを確かめられません");
		const since = Date.now();
		this.terminal.send(`/model ${model}\r`);
		const deadline = since + MODEL_CONFIRM_MS;
		while (Date.now() < deadline) {
			await sleep(500);
			const report = await api.claudeModel(cwd, since, sessionId).catch(() => null);
			if (report?.id && isModel(report, model)) {
				this.switchedTo = model;
				return true;
			}
		}
		throw new Error(`モデルが ${MODEL_NAMES[model]} に切り替わったことを、ステータスラインで確かめられませんでした（使用量のパネルの「使用率を表示する」で登録します）`);
	}

	/** After the queue: back to the default model, since /model also changed it for new sessions. */
	private async restoreModel() {
		const model = this.config().queue.defaultModel;
		if (!this.queueSwitched) return;
		this.queueSwitched = false;
		if (this.switchedTo === null || this.switchedTo === model) return;
		this.switchedTo = null;
		this.terminal.send(`/model ${model}\r`);
	}

	/**
	 * A prompt typed into Claude Code that verTerm stopped to switch the model
	 * first (src/bun/direct-prompt.ts). Claude Code puts a stopped prompt back
	 * in its input box: clear the box, switch, and send the same text again.
	 * The text is sent whatever happens, so what the user typed is never lost.
	 */
	async resendDirect(prompt: string, model: TaskModel, reason: string) {
		// Not in the middle of a queued task being typed.
		while (this.sending) await sleep(200);
		this.sending = true;
		let switched = true;
		try {
			// Claude Code redraws the stopped prompt into its box first.
			await this.quiet(5_000);
			// Claude Code ended meanwhile: typing /model and the text would go to the shell.
			if (this.terminal.status?.agentState?.agent !== "claude") {
				toast("Claude Code が終わっていたため、プロンプトを送り直しませんでした", "error");
				return;
			}
			// Ctrl+U clears one line of the box at a time (a pasted block counts as one).
			this.terminal.send("\x15".repeat(prompt.split("\n").length + 2));
			await sleep(200);
			try {
				await this.switchModel(model, this.terminal.status?.agentState?.sessionId ?? null, true);
			} catch {
				switched = false;
			}
			this.terminal.paste(prompt);
			await sleep(150);
			this.terminal.send("\r");
		} finally {
			this.sending = false;
			this.changed();
		}
		if (switched) toast(`${MODEL_NAMES[model]} に切り替えて送りました（${reason}）`);
		// /model may have been typed before the check failed: say what is known, not what model it ran on.
		else toast(`${MODEL_NAMES[model]} に切り替わったかを確かめられませんでした。本文はそのまま送りました`, "error");
	}

	/** Wait until the terminal has printed nothing for a moment (a slash command finished), or `max` ms. */
	private async quiet(max: number) {
		const end = Date.now() + max;
		// The text itself, not its length: output() keeps only the last 20,000
		// characters, so in a long session its length stops changing while
		// Claude Code is still printing.
		let seen = this.terminal.output();
		let still = Date.now();
		while (Date.now() < end) {
			await sleep(250);
			const now = this.terminal.output();
			if (now !== seen) {
				seen = now;
				still = Date.now();
			} else if (Date.now() - still >= QUIET_MS) return;
		}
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
			if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.isComposing) {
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
		const reasons = [`モデル: ${verdict.reasons.model}`, `文脈: ${verdict.reasons.context}`, verdict.skill ? `スキル: ${verdict.reasons.skill}` : ""].filter(Boolean).join("\n");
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
				if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) done(true);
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
				this.select("モデル", TASK_MODELS, (model) => MODEL_NAMES[model], verdict.model, (model) => queue.override(task.id, { model })),
				this.select("文脈", TASK_CONTEXTS, (context) => CONTEXT_NAMES[context], verdict.context, (context) => queue.override(task.id, { context })),
				this.select("スキル", ["", ...skills], (skill) => skill || "スキルなし", verdict.skill ?? "", (skill) => queue.override(task.id, { skill: skill || null })),
			),
		);
	}
}
