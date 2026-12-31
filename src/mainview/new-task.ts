// "New task in its own worktree": a dialog that asks for a branch, then types
// `git worktree add` (and the agent) into a terminal of a new group, so the
// person sees what runs and its errors. The app itself writes nothing.

import type { GitIssue, GitWorktreeInfo } from "../shared/config";
import { shellQuote } from "../shared/shell-quote";
import { shortenHome } from "../shared/tilde";
import { api } from "./api";
import { h, textButton } from "./dom";
import { composing } from "./ime";
import { closeOverlays, focusOwner, giveBack, keepFocusIn, overlayClosed, overlayOpened, toast } from "./overlay";
import type { TerminalTab } from "./terminal";
import type { WorkspaceManager } from "./workspaces";

export type TaskAgent = "none" | "claude" | "codex";

const AGENTS: [TaskAgent, string][] = [
	["none", "なし"],
	["claude", "Claude Code"],
	["codex", "Codex"],
];

/** Kept short: the command is typed, and a terminal not yet reading line by line drops what is past its limit. */
const MAX_PROMPT = 2000;

/** The last choice, for this run of the app only. */
let lastAgent: TaskAgent = "claude";

/** Why git would refuse `name` as a new branch (git check-ref-format), or null. */
export function branchNameError(name: string): string | null {
	if (!name) return "ブランチ名を入力してください";
	if (/[\s\x00-\x1f\x7f]/.test(name)) return "空白や制御文字は使えません";
	if (/[~^:?*[\\]/.test(name)) return "~ ^ : ? * [ \\ は使えません";
	if (name.includes("..") || name.includes("@{") || name.includes("//")) return "「..」「//」「@{」は使えません";
	if (name === "@" || name === "HEAD") return "この名前は使えません";
	if (/^[-/]/.test(name)) return "先頭に - や / は使えません";
	if (/[/.]$/.test(name)) return "末尾に / や . は使えません";
	if (name.split("/").some((part) => part.startsWith(".") || part.endsWith(".lock"))) return "「.」で始まる部分や「.lock」で終わる部分は使えません";
	return null;
}

/**
 * Why `setup` cannot stand between the "&&"s of the line, or null. After a ";", "||" or "&" the rest would
 * run (the agent too, in the folder it started from) even if `git worktree add` failed; a "#" would hide it.
 * Parentheses around it are no way out: in fish they mean something else. "2>&1" and "&>" are fine.
 */
export const setupError = (setup: string): string | null =>
	/;|\|\||(^|[^&>])&(?![&>])|[&|\\]\s*$|(^|\s)#/.test(setup) ? "準備のコマンドは && でつないでください（; || & # は不可）" : null;

/** Where a task's worktree goes: beside the repository's main folder. */
export const taskFolder = (main: string, branch: string): string => `${main}-worktrees/${branch.replaceAll("/", "-")}`;

export function taskCommand(task: { main: string; branch: string; base: string; exists: boolean; agent: TaskAgent; prompt: string; include?: boolean; setup?: string }): string {
	const { main, branch, base, exists, agent } = task;
	const dir = shellQuote(taskFolder(main, branch));
	const add = exists ? `${dir} ${shellQuote(branch)}` : `-b ${shellQuote(branch)} ${dir} ${shellQuote(base)}`;
	let command = `git -C ${shellQuote(main)} worktree add ${add} && cd ${dir}`;
	// Written by src/bun/worktree-copy.ts. A file it cannot copy does not stop the task.
	if (task.include) command += ` && ~/.verterm/worktree-copy.sh ${shellQuote(main)}`;
	const setup = task.setup?.replace(/[\x00-\x20\x7f-\x9f]+/g, " ").trim();
	if (setup) command += ` && ${setup}`;
	if (agent === "none") return command;
	command += ` && ${agent}`;
	// One line: a line break would run the command early, and a tab would ask the shell to complete.
	const prompt = task.prompt.replace(/[\x00-\x20\x7f-\x9f]+/g, " ").trim();
	// "--": a prompt that starts with "-" (a list) is not an option.
	if (prompt) command += `${prompt.startsWith("-") ? " --" : ""} ${shellQuote(prompt)}`;
	return command;
}

/** Type `command` once the new shell has drawn its prompt (before that, a long line may be cut short). */
export async function typeAtPrompt(terminal: TerminalTab, command: string) {
	await terminal.whenReady;
	const deadline = Date.now() + 5000;
	let last = "";
	let since = Date.now();
	while (Date.now() < deadline) {
		const screen = terminal.screenText().trim();
		if (screen !== last) {
			last = screen;
			since = Date.now();
		} else if (screen && Date.now() - since >= 300) break;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	terminal.send(`${command}\r`);
}

/** The commands typed here are for a POSIX shell or fish (PowerShell 5.1 has no "&&", and quotes otherwise). */
export const posixShell = (host: { platform: string; shell: string }) => host.platform !== "win32" && /(^|\/)((ba|z|da|k)?sh|fish)$/.test(host.shell);

/** The preparing command last used for a repository. Kept here, not in the repository: only the person's own words are typed. */
const setupKey = (main: string) => `verterm.taskSetup:${main}`;
export function savedSetup(main: string): string {
	try {
		return localStorage.getItem(setupKey(main)) ?? "";
	} catch {
		return "";
	}
}
function saveSetup(main: string, setup: string) {
	try {
		if (setup) localStorage.setItem(setupKey(main), setup);
		else localStorage.removeItem(setupKey(main));
	} catch {
		// ignore storage errors
	}
}

let closeDialog: (() => void) | null = null;
let opening = false;

/** Open the dialog for the workspace in front; while it is open, close it (the shortcut toggles). */
export async function newTask(manager: WorkspaceManager, host: { platform: string; home: string; shell: string }, clean: () => void) {
	if (closeDialog) return closeDialog();
	if (!posixShell(host)) {
		toast("このシェルでは使えません");
		return;
	}
	if (opening) return;
	opening = true;
	const workspace = manager.current;
	const { files } = workspace;
	try {
		const { info } = await files.gitWorktrees();
		if (!info) {
			toast("git リポジトリではありません");
			return;
		}
		showDialog(info, host.home, clean, () => files.gitIssues(), (command, branch) => {
			if (!manager.list.includes(workspace)) return;
			manager.switchTo(workspace);
			const group = manager.newGroup(workspace);
			manager.renameGroup(group, branch);
			const terminal = manager.primaryTerminal(group)!;
			typeAtPrompt(terminal, command).catch((error) => toast(`コマンドを入力できませんでした: ${error instanceof Error ? error.message : String(error)}`, "error"));
		});
	} catch (error) {
		toast(`リポジトリを読めませんでした: ${error instanceof Error ? error.message : String(error)}`, "error");
	} finally {
		opening = false;
	}
}

/** What was typed into a dialog that went away without 作成 or キャンセル (a shortcut, a click beside it): there again in the next one. */
let draft: { main: string; branch: string; prompt: string } | null = null;

function showDialog(
	info: GitWorktreeInfo,
	home: string,
	clean: () => void,
	loadIssues: () => ReturnType<ReturnType<typeof api.forRoot>["gitIssues"]>,
	create: (command: string, branch: string) => void,
) {
	closeOverlays();
	const opener = focusOwner();
	const current = info.current;
	const bases = current && !info.branches.includes(current) ? [current, ...info.branches] : info.branches;

	const branch = h("input.field.settings-input.task-branch", { type: "text", spellcheck: "false", autocomplete: "off", autocapitalize: "off", "aria-label": "ブランチ名" });
	const base = h("select.field.settings-input.task-base", { "aria-label": "元にするブランチ" }, ...bases.map((name) => h("option", { value: name }, name)));
	if (current) base.value = current;
	const agent = h("select.field.settings-input.task-agent", { "aria-label": "エージェント" }, ...AGENTS.map(([value, label]) => h("option", { value }, label)));
	agent.value = lastAgent;
	const prompt = h("textarea.task-prompt", { rows: "3", maxlength: String(MAX_PROMPT), "aria-label": "最初の指示" });
	const setup = h("input.field.settings-input.task-setup", { type: "text", spellcheck: "false", autocomplete: "off", autocapitalize: "off", placeholder: "npm install", "aria-label": "準備のコマンド" });
	setup.value = savedSetup(info.main);
	if (draft?.main === info.main) {
		branch.value = draft.branch;
		prompt.value = draft.prompt;
	}
	const folder = h("div.task-folder");
	const problem = h("div.task-problem", { role: "status" });
	const submit = textButton("作成", () => run(), { primary: true, className: "task-create" });
	const cancel = textButton("キャンセル", () => (close(), (draft = null)), { className: "task-cancel" });

	const update = () => {
		const name = branch.value;
		const error = branchNameError(name);
		const exists = info.branches.includes(name);
		const setupProblem = setupError(setup.value);
		submit.disabled = !!error || !!setupProblem;
		base.disabled = exists;
		prompt.disabled = agent.value === "none";
		const note = name && error ? error : setupProblem ? setupProblem : exists ? "既にあるブランチを使います" : "";
		if (problem.textContent !== note) problem.textContent = problem.title = note;
		folder.textContent = name && !error ? shortenHome(taskFolder(info.main, name), home) : "";
		folder.title = folder.textContent;
		folder.hidden = !!note;
	};

	const filter = h("input.field.settings-input.task-filter", { type: "text", placeholder: "絞り込む", spellcheck: "false", "aria-label": "Issue を絞り込む" });
	const list = h("div.task-issues");
	let issues: GitIssue[] | null | undefined;
	const matching = () => {
		const query = filter.value.trim().toLowerCase();
		return (issues ?? []).filter((issue) => `#${issue.number} ${issue.title}`.toLowerCase().includes(query));
	};
	// Only the number goes into the command: the title and body are anyone's text.
	const choose = (issue: GitIssue) => {
		branch.value = `issue-${issue.number}`;
		prompt.value = `GitHub の Issue #${issue.number} に対応してください（\`gh issue view ${issue.number}\` で読めます）。`;
		update();
		branch.focus();
	};
	const drawIssues = () => {
		const shown = matching();
		const empty =
			issues === undefined ? "読み込み中…"
			: issues === null ? "Issue を取得できません（gh が必要です）"
			: "Issue はありません";
		list.replaceChildren(
			...(shown.length
				? shown.map((issue) =>
						h("button.task-issue", { type: "button", title: issue.title, onClick: () => choose(issue) }, h("span.task-issue-number", null, `#${issue.number}`), h("span.task-issue-title", null, issue.title)),
					)
				: [h("div.task-empty", null, empty)]),
		);
	};

	const field = (label: string, control: HTMLElement) => h("label.task-field", null, h("span.task-label", null, label), control);
	const panel = h(
		"div.task-dialog",
		{ role: "dialog", "aria-modal": "true", "aria-label": "新しいタスク" },
		h("div.task-head", null, h("h2.task-title", null, "新しいタスク"), textButton("片付ける…", () => (close(), clean()), { className: "task-clean", attrs: { title: "作業ツリーを片付ける" } })),
		h(
			"div.task-body",
			null,
			field("ブランチ名", branch),
			h("div.task-pair", null, field("元にするブランチ", base), field("エージェント", agent)),
			field("準備のコマンド（任意。そのまま保存されるので、トークンは書かない）", setup),
			field("最初の指示（任意）", prompt),
			h("div.task-field.issues", null, h("span.task-label", null, "Issue から始める"), filter, list),
		),
		h("div.task-actions", null, h("div.task-status", null, folder, problem), cancel, submit),
	);
	const backdrop = h("div.task-backdrop", null, panel);

	const close = () => {
		draft = { main: info.main, branch: branch.value, prompt: prompt.value };
		window.removeEventListener("keydown", onKey, true);
		backdrop.remove();
		closeDialog = null;
		overlayClosed(close);
		giveBack(opener);
	};
	const run = () => {
		const name = branch.value;
		if (branchNameError(name) || setupError(setup.value)) return;
		lastAgent = agent.value as TaskAgent;
		saveSetup(info.main, setup.value.trim());
		const command = taskCommand({ main: info.main, branch: name, base: base.value || "HEAD", exists: info.branches.includes(name), agent: lastAgent, prompt: prompt.value, include: info.include, setup: setup.value });
		close();
		draft = null;
		create(command, name);
	};
	const onKey = (event: KeyboardEvent) => {
		if (!backdrop.contains(event.target as Node) && event.target !== document.body) return; // something laid over the dialog
		if (composing(event)) return; // Enter and Esc that end an IME conversion are its own
		if (event.key === "Tab") return keepFocusIn(panel, event);
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			close();
		} else if (event.key === "Enter") {
			const submits = event.target === branch || event.target === setup || (event.target === prompt && (event.metaKey || event.ctrlKey));
			if (!submits && event.target !== filter) return;
			event.preventDefault();
			if (submits) run();
			else if (matching()[0]) choose(matching()[0]!);
		}
	};

	for (const control of [branch, base, agent, setup]) control.addEventListener("input", update);
	agent.addEventListener("change", update);
	filter.addEventListener("input", drawIssues);
	backdrop.addEventListener("mousedown", (down) => {
		if (down.target === backdrop) close();
	});
	window.addEventListener("keydown", onKey, true);
	document.body.append(backdrop);
	overlayOpened(close);
	closeDialog = close;
	update();
	drawIssues();
	branch.focus();
	loadIssues()
		.then((answer) => answer.issues)
		.catch(() => null)
		.then((answer) => {
			issues = answer;
			drawIssues();
		});
}
