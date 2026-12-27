// A folder's own layout (.verterm/layout.json, ~/.verterm/layouts.json): the
// question asked before the folder's file runs commands, and the current panes
// written back as a layout. See src/bun/folder-layout.ts.

import type { FolderLayoutSpec, LayoutState } from "../shared/config";
import { h, textButton } from "./dom";

/**
 * A card over `host` (a terminal) listing the commands the folder's file would
 * run, with 実行する and 実行しない. Nothing runs until 実行する is pressed.
 */
export function approvalBar(host: HTMLElement, commands: string[], actions: { run(): void; skip(): void }): HTMLElement {
	const close = () => bar.remove();
	const bar = h(
		"div.layout-approval",
		{ role: "group", "aria-label": "フォルダーのコマンドの確認" },
		h("div.layout-approval-title", null, "このフォルダーの .verterm/layout.json にある、次のコマンドを実行しようとしています"),
		h("ul.layout-approval-list", null, ...commands.map((command) => h("li", null, h("code", null, command)))),
		h("div.layout-approval-note", null, "中身を確かめてから実行してください。実行すると、このファイルの今の内容を覚え、ここにあるコマンドはどれも確かめずに実行します。内容が変わったら、もう一度確かめます。"),
		h(
			"div.layout-approval-actions",
			null,
			textButton(
				"実行する",
				() => {
					close();
					actions.run();
				},
				{ primary: true, className: "layout-approval-run" },
			),
			textButton(
				"実行しない",
				() => {
					close();
					actions.skip();
				},
				{ className: "layout-approval-skip" },
			),
		),
	);
	host.append(bar);
	return bar;
}

/** Where `path` is inside `root`: "" for the folder itself, null outside it. */
function inside(root: string, path: string): string | null {
	const trim = (value: string) => value.replace(/[\\/]+$/, "");
	const base = trim(root);
	const target = trim(path);
	if (target === base) return "";
	for (const separator of ["/", "\\"]) {
		if (target.startsWith(base + separator)) return target.slice(base.length + 1).replaceAll("\\", "/");
	}
	return null;
}

/**
 * The current panes as a folder layout: terminals only (files, diffs and
 * browsers are left out, and a pane with none of them drops out of the split),
 * each with its folder relative to `root` and the command it was started with.
 * Null when there is no terminal.
 */
export function specFromLayout(state: LayoutState, root: string, commandOf: (id: string | undefined) => string | null): FolderLayoutSpec | null {
	if (state.type === "split") {
		const a = specFromLayout(state.a, root, commandOf);
		const b = specFromLayout(state.b, root, commandOf);
		if (a && b) return { direction: state.direction, ratio: Math.round(state.ratio * 100) / 100, a, b };
		return a ?? b;
	}
	const tabs = state.tabs.flatMap((tab) => {
		if (tab.kind !== "terminal") return [];
		const spec: { cwd?: string; command?: string } = {};
		const cwd = tab.cwd ? inside(root, tab.cwd) : null;
		if (cwd) spec.cwd = cwd;
		const command = commandOf(tab.id);
		if (command) spec.command = command;
		return [spec];
	});
	return tabs.length > 0 ? { tabs } : null;
}
