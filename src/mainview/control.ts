// Carries out what the `verterm` command asks (src/bun/control.ts): the view
// asks the server for the next request, does it, and answers.

import { KEYS, MAX_STATUSES, type ControlReply, type ControlRequest, type ControlResult } from "../shared/control";
import { api } from "./api";
import type { TaskHost } from "./tasks";
import type { TerminalTab } from "./terminal";
import { afterComposition } from "./terminal-input";
import type { Workspace, WorkspaceManager } from "./workspaces";

/** Wait before asking again after the server could not be reached. */
const RETRY_MS = 2000;
/** How long `send` waits for a terminal to be ready (under the server's 15 s for an answer). */
const READY_MS = 10_000;

/** The terminal's shell, ready for input; an error if it does not get there in time. */
async function ready(view: TerminalTab) {
	// A tab in a workspace in the background may not have started its shell yet.
	view.startNow();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<never>((_, fail) => {
		timer = setTimeout(() => fail(new Error("the terminal is not ready yet")), READY_MS);
	});
	try {
		await Promise.race([view.whenReady, late]);
	} finally {
		clearTimeout(timer);
	}
	// Ready once, gone since: what is typed would go nowhere, and the caller would think it went.
	if (!view.connected()) throw new Error("the pane's shell has ended or lost its connection (open a new tab)");
}

/** Answer the `verterm` command's requests for as long as the page is open. */
export function serveControl(workspaces: WorkspaceManager, host: () => TaskHost) {
	const loop = async () => {
		for (;;) {
			let next: Awaited<ReturnType<typeof api.controlNext>>;
			try {
				next = await api.controlNext();
			} catch {
				await new Promise((done) => setTimeout(done, RETRY_MS));
				continue;
			}
			if (!next) continue;
			// Not awaited: one request waiting for its terminal does not hold up the others.
			const { id, request } = next;
			void carryOut(workspaces, request, host())
				.then(
					(result): ControlReply => ({ ok: true, result }),
					(error): ControlReply => ({ ok: false, error: error instanceof Error ? error.message : String(error) }),
				)
				.then((reply) => api.controlReply(id, reply))
				.catch(() => {});
		}
	};
	void loop();
}

/** The terminal tab `id` and its workspace. */
function findPane(workspaces: WorkspaceManager, id: string | null): { workspace: Workspace; view: TerminalTab } {
	if (id === null) throw new Error("no pane given, and the command is not running in a verTerm terminal (--pane <id>)");
	for (const workspace of workspaces.list) {
		const view = workspaces.terminals(workspace).find((terminal) => terminal.scrollbackId === id);
		if (view) return { workspace, view };
	}
	throw new Error(`no pane ${id} (verterm list shows them)`);
}

export async function carryOut(workspaces: WorkspaceManager, request: ControlRequest, host: TaskHost): Promise<ControlResult> {
	switch (request.op) {
		case "list":
			return {
				workspaces: workspaces.list.map((workspace, index) => ({
					index,
					name: workspace.root.display,
					path: workspace.root.path,
					current: workspace === workspaces.current,
					panes: workspaces.terminals(workspace).map((view) => ({
						id: view.scrollbackId,
						title: view.title,
						cwd: view.status?.cwdPath ?? null,
						focused: workspace.layout.activeView === view,
					})),
					status: Object.fromEntries(workspace.status),
				})),
			};
		case "split": {
			await new Promise<void>((resolve) => afterComposition(resolve));
			const { workspace, view } = findPane(workspaces, request.pane);
			// In the group the pane is in, which need not be the one on screen.
			const added = workspaces.groupOf(workspace, view)?.layout.splitBeside(view, request.direction === "right" ? "row" : "column");
			if (!added || added.kind !== "terminal") throw new Error("could not split the pane");
			const terminal = added as TerminalTab;
			if (request.command !== null) {
				const command = request.command;
				void terminal.whenReady.then(() => terminal.send(`${command}\r`)).catch(() => {});
			}
			// Split from a workspace in the background: start the new shell now, so that it can be typed into.
			terminal.startNow();
			return { pane: terminal.scrollbackId };
		}
		case "send": {
			const { view } = findPane(workspaces, request.pane);
			await ready(view);
			view.send(request.text);
			return {};
		}
		case "send-key": {
			const { view } = findPane(workspaces, request.pane);
			await ready(view);
			view.send(KEYS[request.key]!);
			return {};
		}
		case "notify": {
			const { workspace, view } = findPane(workspaces, request.pane);
			workspaces.notice(workspace, view, request.title, request.body);
			return {};
		}
		case "status-set": {
			const { workspace } = findPane(workspaces, request.pane);
			if (!workspace.status.has(request.key) && workspace.status.size >= MAX_STATUSES) {
				throw new Error(`a workspace keeps at most ${MAX_STATUSES} status lines (verterm status clear <key>)`);
			}
			workspaces.setStatus(workspace, request.key, request.text);
			return {};
		}
		case "status-clear": {
			const { workspace } = findPane(workspaces, request.pane);
			workspaces.setStatus(workspace, request.key, null);
			return {};
		}
		case "task-start": {
			// Without its reports nobody could tell when the child is done.
			if (!(await api.agentHooks()).claude) throw new Error("Claude Code's state is not registered: the user has to press 登録する in verTerm's settings (エージェント)");
			await new Promise<void>((resolve) => afterComposition(resolve));
			const { workspace, view } = findPane(workspaces, request.pane);
			return { tasks: [await workspaces.tasks.start(workspace, view, host, request)] };
		}
		case "task-list":
			return { tasks: await workspaces.tasks.listWithReplies(findPane(workspaces, request.pane).view.scrollbackId) };
		case "task-take":
			return await workspaces.tasks.take(findPane(workspaces, request.pane).view.scrollbackId);
		case "task-send":
			await workspaces.tasks.send(findPane(workspaces, request.pane).view.scrollbackId, request.branch, request.text);
			return {};
	}
}
