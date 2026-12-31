// "Clean up worktrees": a dialog that lists the repository's worktrees with what
// is left in each, then types `git worktree remove` for the chosen ones into a
// terminal of a new group. As in new-task.ts, the app itself writes nothing, and
// nothing is forced: git refuses a folder with changes and a branch not merged.

import type { GitWorktree } from "../shared/config";
import { shellQuote } from "../shared/shell-quote";
import { shortenHome } from "../shared/tilde";
import { badge, h, textButton } from "./dom";
import { composing } from "./ime";
import { posixShell, typeAtPrompt } from "./new-task";
import { closeOverlays, focusOwner, giveBack, keepFocusIn, overlayClosed, overlayOpened, toast } from "./overlay";
import type { WorkspaceManager } from "./workspaces";

/** Why a worktree cannot be chosen, or null. */
export function keepReason(tree: GitWorktree, inUse: boolean): string | null {
	if (inUse) return "使用中";
	if (tree.locked) return "ロック中";
	if (tree.changes === null || tree.ahead === null) return "状態を読めません";
	if (tree.changes > 0) return `未コミット ${tree.changes} 件`;
	// Without a branch, nothing would point at its commits any more.
	if (!tree.branch && tree.ahead > 0) return `ブランチのないコミット ${tree.ahead} 件`;
	return null;
}

/** What is said of a worktree that can go. */
export function stateText(tree: GitWorktree): string {
	if (tree.mergedPr !== null) return `PR #${tree.mergedPr} マージ済み`;
	return tree.ahead ? `未マージのコミット ${tree.ahead} 件` : "未マージのコミットなし";
}

/** `-d`, never `-D`: a branch git does not know to be merged stays. */
export function cleanCommand(main: string, trees: Pick<GitWorktree, "path" | "branch">[]): string {
	const git = `git -C ${shellQuote(main)}`;
	const each = trees.map(({ path, branch }) => `${git} worktree remove ${shellQuote(path)}${branch ? ` && ${git} branch -d ${shellQuote(branch)}` : ""}`);
	return each.join("; ");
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
		// A terminal is in it, or a workspace shows it (its terminals may all be closed).
		const inUse = (path: string) =>
			manager.list.some((each) =>
				[each.root.path, ...manager.terminals(each).map((terminal) => terminal.status?.cwdPath)].some((at) => at === path || !!at?.startsWith(`${path}/`)),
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
	const submit = textButton("削除", () => run(), { primary: true, className: "clean-remove" });
	const cancel = textButton("キャンセル", () => close(), { className: "task-cancel" });
	const count = h("div.task-status", { role: "status" });
	const update = () => {
		submit.disabled = chosen.size === 0;
		count.textContent = `${chosen.size} 件を選択`;
	};
	const rows = trees.map((tree) => {
		const kept = keepReason(tree, inUse(tree.path));
		const box = h("input", { type: "checkbox", disabled: kept !== null });
		box.addEventListener("change", () => {
			if (box.checked) chosen.add(tree);
			else chosen.delete(tree);
			update();
		});
		const name = tree.branch ?? "（ブランチなし）";
		return h(
			"label.clean-row",
			{ title: `${name}\n${tree.path}` },
			box,
			h("span.clean-names", null, h("span.clean-branch", null, name), h("span.clean-folder", null, shortenHome(tree.path, home))),
			badge(kept ?? stateText(tree), kept ? "waiting" : "neutral"),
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
