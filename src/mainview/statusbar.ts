// The bar under the window: keep awake, the ports the terminals listen on, and
// what the terminals cost. Data: the terminals' own status (ports) and
// src/bun/{keep-awake,resources}.ts.
//
// It is updated on every status a terminal reports, so the DOM is touched only
// where something changed.

import type { ResourceUsage, Resources } from "../shared/config";
import { api } from "./api";
import { h } from "./dom";
import { icons } from "./icons";
import { contextMenu, type MenuItem, toast } from "./overlay";
import { baseName } from "./paths";
import type { TerminalTab } from "./terminal";
import type { Workspace, WorkspaceManager } from "./workspaces";

const POLL_MS = 10_000;

const cpuText = (cpu: number) => `${Math.round(cpu)}%`;
const memoryText = (bytes: number) => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`);

export interface StatusBar {
	/** The terminals may have changed. */
	update(): void;
	/** The setting was edited: show or hide. */
	redraw(): void;
}

export function setupStatusbar(el: HTMLElement, manager: WorkspaceManager, show: () => boolean, isWindows: boolean): StatusBar {
	const item = (name: string, icon: string, title: string, onClick: (event: MouseEvent) => void) => {
		const text = h("span.statusbar-text");
		const button = h(`button.statusbar-item.${name}`, { title, onClick }, h("span.statusbar-icon", { html: icon }), text);
		return { button, text };
	};
	const setText = (target: HTMLElement, value: string) => {
		if (target.textContent !== value) target.textContent = value;
	};

	// ── Keep awake ──
	const awake = item("awake", icons.coffee, "", () => void setAwake(!isAwake()));
	const isAwake = () => awake.button.getAttribute("aria-pressed") === "true";
	const showAwake = (on: boolean) => {
		if (awake.button.getAttribute("aria-pressed") === String(on)) return;
		awake.button.setAttribute("aria-pressed", String(on));
		awake.button.title = on ? "スリープを止めています（押すと戻します）" : "スリープを止める";
		setText(awake.text, on ? "起きたまま" : "スリープ可");
	};
	const setAwake = async (on: boolean) => {
		try {
			showAwake((await api.setKeepAwake(on)).on);
		} catch (error) {
			toast(`スリープの抑止を切り替えられませんでした: ${error instanceof Error ? error.message : String(error)}`, "error");
		}
	};
	// Shown only once the main process says it can.
	awake.button.hidden = true;
	showAwake(false);
	api.keepAwake().then((state) => {
		awake.button.hidden = !state.supported;
		showAwake(state.on);
	}, console.error);

	// ── Ports ──
	/** Each port some terminal listens on, with the workspaces it is in. */
	const listening = (): { port: number; workspace: Workspace }[] =>
		manager.list
			.flatMap((workspace) => [...new Set(manager.terminals(workspace).flatMap((terminal) => terminal.status?.ports ?? []))].map((port) => ({ port, workspace })))
			.sort((a, b) => a.port - b.port);
	const ports = item("ports", icons.plug, "待ち受けているポート", (event) => {
		const items: MenuItem[] = listening().map(({ port, workspace }) => ({
			label: `:${port} — ${workspace.root.name}`,
			run: () => manager.openBrowser(manager.current, `http://localhost:${port}`),
		}));
		contextMenu(event, items.length ? items : [{ label: "待ち受けているポートはありません", disabled: true, run: () => {} }], ports.button);
	});

	// ── Resources ──
	let usage: ResourceUsage | null = null;
	const resources = item("resources", icons.activity, "ターミナルの CPU とメモリー", (event) => {
		const rows: { cost: Resources; menu: MenuItem }[] = [];
		for (const workspace of manager.list) {
			for (const view of manager.terminals(workspace)) {
				const cost = usage?.panes[view.scrollbackId];
				if (cost) rows.push({ cost, menu: { label: terminalLabel(workspace, view, cost), run: () => goTo(workspace, view) } });
			}
		}
		rows.sort((a, b) => b.cost.memory - a.cost.memory);
		contextMenu(event, rows.length ? rows.map((row) => row.menu) : [{ label: "計測中のターミナルはありません", disabled: true, run: () => {} }], resources.button);
	});
	const terminalLabel = (workspace: Workspace, view: TerminalTab, cost: Resources) => {
		const status = view.status;
		const folder = status?.cwdPath ? baseName(status.cwdPath) : workspace.root.name;
		const program = status?.agent ?? status?.process;
		return `${folder}${program ? ` · ${program}` : ""} — CPU ${cpuText(cost.cpu)}, ${memoryText(cost.memory)}`;
	};
	const goTo = (workspace: Workspace, view: TerminalTab) => {
		manager.reveal(workspace, view);
		view.focus?.();
	};
	resources.button.hidden = true;
	let polling = false;
	/** Only while someone can see it. */
	const poll = async () => {
		if (polling || el.hidden || document.hidden) return;
		polling = true;
		try {
			// The program that holds the machine awake may have ended on its own.
			if (isAwake()) showAwake((await api.keepAwake()).on);
			if (!isWindows) {
				usage = await api.resources();
				if (usage) {
					setText(resources.text, `CPU ${cpuText(usage.total.cpu)} · ${memoryText(usage.total.memory)}`);
					resources.button.hidden = false;
				}
			}
		} catch {
			// keep showing the last known numbers
		} finally {
			polling = false;
		}
	};

	el.append(awake.button, ports.button, resources.button);
	const update = () => {
		if (el.hidden) return;
		const count = new Set(listening().map(({ port }) => port)).size;
		setText(ports.text, String(count));
		ports.button.setAttribute("aria-label", `待ち受けているポート ${count} 件`);
	};
	const redraw = () => {
		const hidden = !show();
		if (el.hidden === hidden) return;
		el.hidden = hidden;
		// Without its button, nothing would say the machine is held awake, or turn it off.
		if (hidden) {
			if (isAwake()) void setAwake(false);
			return;
		}
		update();
		void poll();
	};
	redraw();
	setInterval(() => void poll(), POLL_MS);
	document.addEventListener("visibilitychange", () => void poll());
	return { update, redraw };
}
