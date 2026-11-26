// Read-only unified diff of one file against HEAD.

import { h } from "../dom";
import { icons } from "../icons";
import type { TabView } from "../layout";
import { createFindBar } from "../findbar";
import { baseName } from "../paths";
import { errorBox, type ViewerContext } from "./shared";

export const diffKey = (rootId: string, path: string) => `diff:${rootId}:${path}`;

function renderDiff(diff: string): HTMLElement {
	const table = h("div.diff");
	let oldLine = 0;
	let newLine = 0;
	for (const line of diff.replace(/\n$/, "").split("\n")) {
		const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
		if (hunk) {
			oldLine = Number(hunk[1]);
			newLine = Number(hunk[2]);
			table.append(h("div.diff-row.hunk", null, h("span.diff-num"), h("span.diff-num"), h("span.diff-text", null, line)));
			continue;
		}
		// File headers ("diff --git", "index", "---", "+++") before the first hunk.
		if (oldLine === 0 && newLine === 0) continue;
		const kind = line[0] === "+" ? "add" : line[0] === "-" ? "del" : line[0] === "\\" ? "meta" : "ctx";
		table.append(
			h(
				`div.diff-row.${kind}`,
				null,
				h("span.diff-num", null, kind === "add" || kind === "meta" ? "" : String(oldLine)),
				h("span.diff-num", null, kind === "del" || kind === "meta" ? "" : String(newLine)),
				h("span.diff-text", null, line || " "),
			),
		);
		if (kind === "ctx" || kind === "del") oldLine++;
		if (kind === "ctx" || kind === "add") newLine++;
	}
	return table;
}

export function createDiffTab(path: string, ctx: ViewerContext): TabView {
	const body = h("div.viewer-scroll");
	const open = h("button.text-btn", { onClick: () => ctx.openFile(path) }, "ファイルを開く");
	const el = h("div.viewer", null, h("div.viewer-bar", null, h("span.viewer-path", null, `${path}（HEAD との差分）`), open), body);
	const find = createFindBar(el, () => body);
	// The watcher re-reads the diff every few seconds; redraw only when it changed.
	let shown: string | null = null;
	return {
		kind: "diff",
		title: `${baseName(path)} (diff)`,
		icon: icons.diff,
		key: diffKey(ctx.files.id, path),
		rootId: ctx.files.id,
		state: () => ({ kind: "diff", path }),
		// `path` stays unset so the file tree does not select a diff; the
		// watcher re-reads visible diffs periodically instead.
		el,
		find: () => find.open(),
		async reload() {
			try {
				const diff = await ctx.files.gitDiff(path);
				if (diff === shown) return;
				shown = diff;
				body.replaceChildren(diff.trim() ? renderDiff(diff) : h("div.viewer-empty", null, "HEAD との差分はありません"));
			} catch (error) {
				shown = null;
				body.replaceChildren(errorBox(error));
			}
		},
	};
}
