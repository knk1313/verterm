// Child agents: `verterm task start`, run by an agent in a verTerm terminal (the
// parent), opens a group with Claude Code in a worktree of its own (the child).
// `verterm task wait` asks here for what the children have to say.
//
// The parent is never typed to: its `wait` ends when a child finished, asks or
// stopped, which Claude Code tells it of (a background command that ended). Text
// typed into its terminal could answer a permission prompt instead.
//
// Kept for this run of the app only: restored after a restart, a child is a group
// like any other.

import type { AgentState, TerminalStatus } from "../shared/config";
import type { ControlTask, TaskPhase } from "../shared/control";
import { shellQuote } from "../shared/shell-quote";
import { MAX_WORKING } from "../shared/task-guide";
import { api } from "./api";
import { branchNameError, posixShell, savedSetup, taskCommand, taskFolder, typeAtPrompt } from "./new-task";
import { sanitizePaste } from "./terminal-input";
import type { TerminalTab } from "./terminal";
import type { Group, Workspace, WorkspaceManager } from "./workspaces";

export interface TaskHost {
	platform: string;
	home: string;
	shell: string;
}

interface Task {
	/** The parent's terminal (its scrollbackId). */
	parent: string;
	title: string;
	branch: string;
	base: string;
	folder: string;
	group: Group;
	terminal: TerminalTab;
	phase: TaskPhase;
	/** The parent has been told of this phase (or has no need to be). */
	told: boolean;
	/** The agent has reported at least once: gone after that, it ended. */
	reported: boolean;
	/** Since when the terminal has been at its prompt, or the agent silent, before the first report. */
	quietSince: number;
	quiet: "prompt" | "agent" | null;
	/** When the last message was sent: until the agent reports again, an older "done" is about the turn before. */
	sentAt: number;
}

/** At the prompt this long without the agent ever starting: a command before it failed. */
const FAILED_MS = 15_000;
/** The agent runs but reports nothing: a question of its own before the session starts (whether to trust the folder). */
const SILENT_MS = 30_000;
/** A message sent is taken up within this time, or the child counts as done as before. */
const TAKEN_UP_MS = 30_000;
/** The Enter goes this long after the pasted text, so it is not taken for part of it. */
const SUBMIT_MS = 300;
/** Of a child's reply, its last characters: the report is at the end. */
const MAX_REPLY = 12_000;

const NEWS: ReadonlySet<TaskPhase> = new Set<TaskPhase>(["waiting", "done", "failed", "ended", "closed"]);
const WORKING: ReadonlySet<TaskPhase> = new Set<TaskPhase>(["starting", "running", "waiting"]);

/** Where a child is by its terminal's status, apart from what only time tells (see TaskBook.look). */
export function phaseOf(status: Pick<TerminalStatus, "agent" | "process"> & { agentState: AgentState | null }, reported: boolean): TaskPhase {
	const state = status.agentState;
	// Idle for a while, Claude Code says it waits for input: it finished, and asks nothing.
	if (state) return state.state === "waiting" && state.asking === false ? "done" : state.state;
	if (!reported) return "starting";
	return status.agent || status.process ? "running" : "ended";
}

export class TaskBook {
	private tasks: Task[] = [];

	constructor(private manager: WorkspaceManager) {}

	/** Whether `group` is a child whose parent is still open in `workspace` (its row is indented). */
	isChild(workspace: Workspace, group: Group): boolean {
		const task = this.tasks.find((each) => each.group === group);
		return !!task && this.manager.terminals(workspace).some((terminal) => terminal.scrollbackId === task.parent);
	}

	/** Look at a child again: its terminal reported, or the parent asks. */
	look(task: Task) {
		const { terminal } = task;
		const open = this.manager.list.some((workspace) => this.manager.terminals(workspace).includes(terminal));
		let phase: TaskPhase = "closed";
		if (open) {
			const status = terminal.status;
			if (!status) return;
			task.reported ||= status.agentState !== null;
			phase = phaseOf(status, task.reported);
			// Done, then idle for a minute: "waiting" again, said to ask nothing only once its transcript is read. Not news.
			if (phase === "waiting" && task.phase === "done" && !status.agentState!.asking) return;
			if (phase === "done" && status.agentState!.since <= task.sentAt && Date.now() - task.sentAt < TAKEN_UP_MS) phase = "running";
			if (phase === "starting") {
				const quiet = status.agent ? "agent" : status.process ? null : "prompt";
				if (quiet !== task.quiet) {
					task.quiet = quiet;
					task.quietSince = Date.now();
				}
				const quietFor = Date.now() - task.quietSince;
				if (quiet === "prompt" && quietFor > FAILED_MS) phase = "failed";
				else if (quiet === "agent" && quietFor > SILENT_MS) phase = "waiting";
			}
		}
		if (phase === task.phase) return;
		task.phase = phase;
		task.told = !NEWS.has(phase);
	}

	/** A terminal reported its status. */
	noticeStatus(terminal: TerminalTab) {
		const task = this.tasks.find((each) => each.terminal === terminal);
		if (task) this.look(task);
	}

	private of(parent: string): Task[] {
		const own = this.tasks.filter((task) => task.parent === parent);
		for (const task of own) this.look(task);
		return own;
	}

	private describe(task: Task): ControlTask {
		const detail =
			task.phase === "failed" ? task.terminal.screenText().trimEnd().split("\n").slice(-15).join("\n")
			: task.phase === "waiting" ? (task.terminal.status?.agentState?.detail ?? null)
			: null;
		return { branch: task.branch, title: task.title, base: task.base, folder: task.folder, phase: task.phase, detail, reply: null };
	}

	list(parent: string): ControlTask[] {
		return this.of(parent).map((task) => this.describe(task));
	}

	/** The children with what each said last: also what a `wait` that was cut off had taken. */
	listWithReplies(parent: string): Promise<ControlTask[]> {
		return Promise.all(this.of(parent).map((task) => this.withReply(task)));
	}

	private async withReply(task: Task): Promise<ControlTask> {
		return { ...this.describe(task), reply: task.phase === "done" || task.phase === "ended" ? await lastReply(task.terminal.scrollbackId) : null };
	}

	/** What the parent has not been told yet, and how many children may still have something to say. */
	async take(parent: string): Promise<{ tasks: ControlTask[]; working: number }> {
		const own = this.of(parent);
		const news = own.filter((task) => !task.told);
		// At once, before the replies are read: another `wait` may ask meanwhile.
		for (const task of news) task.told = true;
		const tasks = await Promise.all(news.map((task) => this.withReply(task)));
		// Told once, a closed child is over: its branch may be used again.
		this.tasks = this.tasks.filter((task) => !(task.phase === "closed" && task.told));
		return { tasks, working: own.filter((task) => WORKING.has(task.phase)).length };
	}

	/** Open a child of the agent in `parent`. `prompt` is the file with its instructions; `agent` stands in for Claude Code in the smoke test. */
	async start(workspace: Workspace, parent: TerminalTab, host: TaskHost, asked: { branch: string; base: string | null; title: string | null; prompt: string }, agent = "claude"): Promise<ControlTask> {
		if (!posixShell(host)) throw new Error("this shell is not supported (bash, zsh, fish and the like)");
		if (this.tasks.some((task) => task.group === this.manager.groupOf(workspace, parent))) throw new Error("a child agent cannot have children of its own");
		const { branch } = asked;
		const wrong = branchNameError(branch);
		if (wrong) throw new Error(`--branch: ${wrong}`);
		const root = parent.status?.root;
		const { info } = root ? await api.forRoot(root.id).gitWorktrees() : { info: null };
		if (!info) throw new Error("the parent's folder is not in a git repository");
		if (info.branches.includes(branch)) throw new Error(`the branch ${branch} exists already: choose another name`);
		// Checked after the last wait: several may be started at once.
		const own = this.of(parent.scrollbackId);
		if (own.filter((task) => WORKING.has(task.phase)).length >= MAX_WORKING) throw new Error(`${MAX_WORKING} children are at work already: wait for one to finish (verterm task wait)`);
		if (own.some((task) => task.branch === branch)) throw new Error(`there is a child on ${branch} already (verterm task send ${branch})`);
		const base = asked.base ?? info.current;
		if (!base || (base !== info.current && !info.branches.includes(base))) throw new Error(`no local branch ${asked.base ?? ""} to start from`);
		const command = taskCommand({ main: info.main, branch, base, exists: false, agent: "none", prompt: "", include: info.include, setup: savedSetup(info.main) });

		const beside = [parent, ...own.map((task) => task.terminal)];
		const { group, terminal } = this.manager.addBehind(workspace, asked.title || branch, beside);
		const task: Task = {
			parent: parent.scrollbackId,
			title: asked.title || branch,
			branch,
			base,
			folder: taskFolder(info.main, branch),
			group,
			terminal,
			phase: "starting",
			told: true,
			reported: false,
			quiet: null,
			sentAt: 0,
			quietSince: Date.now(),
		};
		this.tasks.push(task);
		// The instructions stay in their file: typed, a long text would be cut short, and its line breaks lost.
		void typeAtPrompt(terminal, `${command} && ${agent} -- "$(cat ${shellQuote(asked.prompt)})"`).catch(() => {});
		return this.describe(task);
	}

	/** Give a child a message, as if typed into its box. Never into a question: the text or the Enter could answer it. */
	async send(parent: string, branch: string, text: string): Promise<void> {
		const task = this.of(parent).find((each) => each.branch === branch);
		if (!task || task.phase === "closed") throw new Error(`no child on ${branch} (verterm task list shows them)`);
		const { terminal } = task;
		const refuse = () => {
			this.look(task);
			if (!terminal.connected() || task.phase === "failed" || task.phase === "ended") return "its agent is not running";
			if (task.phase === "starting") return "it is still starting";
			if (task.phase === "waiting" || terminal.agentScreen() === "question") return "it waits for the user's answer in its own terminal";
			return null;
		};
		const before = refuse();
		if (before) throw new Error(`not sent: ${before}`);
		if (!terminal.bracketedPaste()) throw new Error("not sent: its agent takes no message now");
		terminal.paste(sanitizePaste(text.trimEnd()));
		await new Promise((resolve) => setTimeout(resolve, SUBMIT_MS));
		const after = refuse();
		if (after) throw new Error(`typed but not submitted: ${after}`);
		terminal.send("\r");
		task.sentAt = Date.now();
		this.look(task);
	}
}

/** Its report of being done may be ahead of where its transcript is known to be, and of the transcript's last line. */
const REPLY_MS = 3000;

/** What the agent in the terminal `pane` said last, whole: from its transcript. null when that cannot be read. */
async function lastReply(pane: string): Promise<string | null> {
	for (const end = Date.now() + REPLY_MS; ; ) {
		const reply = await readReply(pane);
		if (reply || Date.now() > end) return reply;
		await new Promise((resolve) => setTimeout(resolve, 300));
	}
}

async function readReply(pane: string): Promise<string | null> {
	let said: string[] = [];
	let after = 0;
	let session: string | null = null;
	try {
		for (;;) {
			const page = await api.conversation(pane, after, session);
			for (const item of page.items) {
				// Only what comes after its last tool: the report, not the remarks on the way.
				if (item.kind === "assistant") said.push(item.text);
				else if (item.kind === "tool" || item.kind === "user") said = [];
			}
			if (!page.more || page.cursor <= after) break;
			after = page.cursor;
			session = page.session;
		}
	} catch {
		return null;
	}
	const reply = said.join("\n\n").trim();
	return reply.length > MAX_REPLY ? `…${reply.slice(-MAX_REPLY)}` : reply || null;
}
