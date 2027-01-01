// "Clean up worktrees": a dialog that lists the repository's worktrees with what
// is left in each, then types `git worktree remove` for the chosen ones into a
// terminal of a new group. As in new-task.ts, the app itself writes nothing, and
// nothing is forced: git refuses a folder with changes and a branch not merged.

import type { GitWorktree } from "../shared/config";
import { shellQuote } from "../shared/shell-quote";
import { shortenHome } from "../shared/tilde";
import { h, textButton } from "./dom";
import { composing } from "./ime";
import { posixShell, typeAtPrompt } from "./new-task";
import { closeOverlays, focusOwner, giveBack, keepFocusIn, overlayClosed, overlayOpened, toast } from "./overlay";
import { baseName } from "./paths";
import type { TerminalTab } from "./terminal";
import type { WorkspaceManager } from "./workspaces";

/** What the list says of a worktree: a word or two in the row, the whole of it in the tooltip. */
export interface TreeState {
	label: string;
	detail: string;
}

/** Why a worktree cannot be chosen, or null. `trees`: all of them. */
export function keepReason(tree: GitWorktree, inUse: boolean, trees: GitWorktree[]): TreeState | null {
	if (inUse) return { label: "使用中", detail: "ターミナルかワークスペースで開いています" };
	if (tree.locked) return { label: "ロック中", detail: "git worktree lock でロックされています" };
	if (tree.changes === null || tree.ahead === null) return { label: "不明", detail: "状態を読めません" };
	if (tree.changes > 0) return { label: "未コミット", detail: `コミットしていない変更が ${tree.changes} 件あります` };
	// One made inside it, in an ignored folder: git would remove it along, with what is not committed there.
	const inner = trees.find((each) => !each.missing && each.path.startsWith(`${tree.path}/`));
	if (inner) return { label: "入れ子", detail: `別の作業ツリー ${inner.branch ?? baseName(inner.path)} が中にあります` };
	// Without a branch, nothing would point at its commits any more.
	if (!tree.branch && tree.ahead > 0) return { label: "ブランチなし", detail: `どのブランチにもないコミットが ${tree.ahead} 件あります` };
	return null;
}

/** What is said of a worktree that can go. */
export function treeState(tree: GitWorktree): TreeState {
	if (tree.missing) return { label: "フォルダーなし", detail: `フォルダーは、もうありません${tree.ahead ? `。マージしていないコミットが ${tree.ahead} 件あります` : ""}` };
	if (tree.mergedPr !== null) return { label: "マージ済み", detail: `PR #${tree.mergedPr} でマージ済み` };
	return tree.ahead ? { label: "未マージ", detail: `マージしていないコミットが ${tree.ahead} 件あります` } : { label: "変更なし", detail: "マージしていないコミットはありません" };
}

/** `-d`, never `-D`: a branch git does not know to be merged stays. */
export function cleanCommand(main: string, trees: Pick<GitWorktree, "path" | "branch">[]): string {
	const git = `git -C ${shellQuote(main)}`;
	const each = trees.map(({ path, branch }) => `${git} worktree remove ${shellQuote(path)}${branch ? ` && ${git} branch -d ${shellQuote(branch)}` : ""}`);
	return each.join("; ");
}

/** Where a terminal is, or, before its shell is started, where it will be. */
export function folderOf(terminal: Pick<TerminalTab, "state">): string | null {
	const saved = terminal.state?.();
	return saved?.kind === "terminal" ? saved.cwd : null;
}

let closeDialog: (() => void) | null = null;
let opening = false;

export async function cleanWorktrees(manager: WorkspaceManager, host: { platform: string; home: string; shell: string }) {
	if (closeDialog) return closeDialog();
	if (!posixShell(host)) {
		toast("このシェルでは使えません");
		return;
	}
	if (opening) return;
	opening = true;
	const workspace = manager.current;
	// Asking GitHub for the merged pull requests may take up to 10 s; an answer from git alone needs no notice.
	const slow = setTimeout(() => toast("作業ツリーを読み込み中…"), 500);
	try {
		const { list } = await workspace.files.gitWorktreeList();
		if (!list) {
			toast("git リポジトリではありません");
			return;
		}
		if (list.trees.length === 0) {
			toast("片付ける作業ツリーはありません");
			return;
		}
		// A terminal is in it (or will be: a restored tab not shown yet has no shell), or a workspace shows it (its terminals may all be closed).
		const inUse = (path: string) =>
			manager.list.some((each) =>
				[each.root.path, ...manager.terminals(each).map(folderOf)].some((at) => at === path || !!at?.startsWith(`${path}/`)),
			);
		showDialog(list.main, list.trees, host.home, inUse, (command) => {
			if (!manager.list.includes(workspace)) return;
			manager.switchTo(workspace);
			const group = manager.newGroup(workspace);
			manager.renameGroup(group, "作業ツリーの片付け");
			typeAtPrompt(manager.primaryTerminal(group)!, command).catch((error) => toast(`コマンドを入力できませんでした: ${error instanceof Error ? error.message : String(error)}`, "error"));
		});
	} catch (error) {
		toast(`作業ツリーを読めませんでした: ${error instanceof Error ? error.message : String(error)}`, "error");
	} finally {
		clearTimeout(slow);
		opening = false;
	}
}

function showDialog(main: string, trees: GitWorktree[], home: string, inUse: (path: string) => boolean, remove: (command: string) => void) {
	closeOverlays();
	const opener = focusOwner();
	const chosen = new Set<GitWorktree>();
	const submit = textButton("削除", () => run(), { className: "clean-remove" });
	const cancel = textButton("キャンセル", () => close(), { className: "task-cancel" });
	const count = h("div.task-status", { role: "status" });
	const update = () => {
		submit.disabled = chosen.size === 0;
		count.textContent = `${chosen.size} 件を選択`;
	};
	// What can go first; what has to stay is below, dimmed.
	const states = trees.map((tree) => ({ tree, kept: keepReason(tree, inUse(tree.path), trees) }));
	const rows = [...states.filter(({ kept }) => !kept), ...states.filter(({ kept }) => kept)].map(({ tree, kept }) => {
		const box = h("input", { type: "checkbox", disabled: kept !== null });
		box.addEventListener("change", () => {
			if (box.checked) chosen.add(tree);
			else chosen.delete(tree);
			update();
		});
		const { label, detail } = kept ?? treeState(tree);
		return h(
			"label.clean-row",
			{ title: `${shortenHome(tree.path, home)}\n${detail}` },
			box,
			h("span.clean-branch", null, tree.branch ?? baseName(tree.path)),
			h("span.clean-state", null, label),
		);
	});
	const panel = h(
		"div.task-dialog",
		{ role: "dialog", "aria-modal": "true", "aria-label": "作業ツリーを片付ける", tabindex: "-1" },
		h("h2.task-title", null, "作業ツリーを片付ける"),
		h("p.clean-warning", null, "フォルダーごと消え、.env なども元に戻せません。"),
		h("div.task-body.clean-list", null, ...rows),
		h("div.task-actions", null, count, cancel, submit),
	);
	const backdrop = h("div.task-backdrop", null, panel);

	const close = () => {
		window.removeEventListener("keydown", onKey, true);
		backdrop.remove();
		closeDialog = null;
		overlayClosed(close);
		giveBack(opener);
	};
	const run = () => {
		// A terminal may have moved into one while the dialog was open.
		const going = trees.filter((tree) => chosen.has(tree));
		const busy = going.find((tree) => inUse(tree.path));
		if (busy) {
			toast(`${busy.branch ?? busy.path} は使用中です`);
			return;
		}
		if (going.length === 0) return;
		close();
		remove(cleanCommand(main, going));
	};
	// Enter does not remove from anywhere: only the button itself does.
	const onKey = (event: KeyboardEvent) => {
		if (!backdrop.contains(event.target as Node) && event.target !== document.body) return;
		if (composing(event)) return;
		if (event.key === "Tab") return keepFocusIn(panel, event);
		if (event.key !== "Escape") return;
		event.preventDefault();
		event.stopPropagation();
		close();
	};
	backdrop.addEventListener("mousedown", (down) => {
		if (down.target === backdrop) close();
	});
	window.addEventListener("keydown", onKey, true);
	document.body.append(backdrop);
	overlayOpened(close);
	closeDialog = close;
	update();
	(panel.querySelector<HTMLElement>("input:not([disabled])") ?? cancel).focus();
}
