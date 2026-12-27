// Jump anywhere: what its picker lists (every tab of every workspace, and the
// groups the user named), the ones that ask for attention first.

import type { AgentState } from "../shared/config";
import { jumpPalette, type PickerItem } from "./palette";
import type { TabView } from "./layout";
import type { TerminalTab } from "./terminal";
import type { Group, WorkspaceManager } from "./workspaces";

const HINTS: Record<AgentState["state"], string> = { waiting: "入力待ち", running: "実行中", done: "完了" };

/** Where an entry goes in the list: lower is earlier. */
function urgency(manager: WorkspaceManager, views: TabView[]): { rank: number; hint?: string } {
	const statuses = views.flatMap((view) => (view.kind === "terminal" ? ((view as TerminalTab).status ?? []) : []));
	const reported = (["waiting", "running", "done"] as const).find((state) => statuses.some((status) => status.agentState?.state === state));
	// An agent without hooks: a command of its that prints output counts as running (as in the sidebar).
	const state = reported ?? (statuses.some((status) => !status.agentState && status.agent && status.busy) ? "running" : undefined);
	const unread = manager.notifications.latestUnreadIn(new Set(views)) !== null;
	const rank = state === "waiting" ? 0 : unread ? 1 : state === "running" ? 2 : 3;
	return { rank, hint: state && HINTS[state] };
}

export function jumpAnywhere(manager: WorkspaceManager) {
	const front = manager.current.layout.activeView;
	const entries: { rank: number; item: PickerItem }[] = [];
	for (const workspace of manager.list) {
		const name = workspace.root.name || workspace.root.display;
		const add = (group: Group, label: string, view: TabView | null, icon: string) => {
			const views = view ? [view] : group.layout.views();
			const { rank, hint } = urgency(manager, views);
			// The group's name as the sidebar shows it, unless the label says it already.
			const groupName = group.name ?? group.layout.activeView?.title;
			const place = groupName && groupName !== label ? `${name} › ${groupName}` : name;
			// Tabs in one folder have the same name: what their agent asks or last said tells them apart.
			const said = view?.kind === "terminal" ? (view as TerminalTab).status?.agentState?.detail : undefined;
			const detail = said ? `${place} · ${said}` : place;
			entries.push({
				rank: view && view === front ? 4 : rank,
				item: {
					label,
					detail,
					hint,
					icon,
					search: `${label} ${detail}`,
					run: () => {
						const target = view ?? group.layout.activeView;
						if (!target) return;
						manager.reveal(workspace, target);
						target.focus?.();
					},
				},
			});
		};
		for (const group of workspace.groups) {
			// An unnamed group is called after its front tab, which has its own entry.
			if (group.name) add(group, group.name, null, group.layout.activeView?.icon ?? "");
			for (const view of group.layout.views()) add(group, view.title, view, view.icon);
		}
	}
	// A stable sort: within one rank, the order on screen.
	jumpPalette(entries.sort((a, b) => a.rank - b.rank).map((entry) => entry.item));
}
