// "Start a parent agent": a group with a Claude Code that has been told how to
// hand work to children (src/mainview/tasks.ts). The command is typed, so the
// person sees what it is started with.

import { api } from "./api";
import { posixShell, typeAtPrompt } from "./new-task";
import { toast } from "./overlay";
import type { TaskHost } from "./tasks";
import type { WorkspaceManager } from "./workspaces";

/** `verterm task` is allowed without a question each time: a child asks for its own permissions. */
export const PARENT_COMMAND = `claude --append-system-prompt "$(verterm task guide)" --allowedTools "Bash(verterm task *)"`;

export async function newParent(manager: WorkspaceManager, host: TaskHost) {
	if (!posixShell(host)) return toast("このシェルでは使えません");
	const workspace = manager.current;
	try {
		// Without the reports nobody could tell when a child is done.
		if (!(await api.agentHooks()).claude) return toast("設定の「エージェント」で、「Claude Code の状態」を登録してください");
	} catch (error) {
		return toast(`Claude Code の状態の登録を確かめられませんでした: ${error instanceof Error ? error.message : String(error)}`, "error");
	}
	if (!manager.list.includes(workspace)) return;
	manager.switchTo(workspace);
	const group = manager.newGroup(workspace);
	manager.renameGroup(group, "親エージェント");
	typeAtPrompt(manager.primaryTerminal(group)!, PARENT_COMMAND).catch((error) => toast(`コマンドを入力できませんでした: ${error instanceof Error ? error.message : String(error)}`, "error"));
}
