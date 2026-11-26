// Sidebar panel: files changed against HEAD. Click a file (or Enter) to see
// its diff; double-click (or Shift+Enter) opens the file itself.

import type { GitFileStatus, GitStatus } from "../shared/config";
import { h } from "./dom";
import { iconFor } from "./icons";
import { baseName, dirName } from "./paths";

const LABELS: Record<GitFileStatus["status"], string> = {
	M: "変更",
	A: "追加",
	D: "削除",
	R: "名前変更",
	U: "競合",
	"?": "未追跡",
};

export interface GitHost {
	openDiff(path: string): void;
	openFile(path: string): void;
}

export class GitPanel {
	readonly el = h("section.side-panel");

	constructor(private host: GitHost) {
		// Up and down walk the list.
		this.el.addEventListener("keydown", (event) => {
			if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
			const rows = [...this.el.querySelectorAll<HTMLElement>(".git-row")];
			const at = rows.indexOf(document.activeElement as HTMLElement);
			if (at < 0) return;
			event.preventDefault();
			rows[Math.max(0, Math.min(rows.length - 1, at + (event.key === "ArrowDown" ? 1 : -1)))]!.focus();
		});
	}

	/** `failed`: the last read of the status failed (as opposed to not having finished yet). */
	render(status: GitStatus | null, failed = false) {
		// The panel is redrawn on every refresh: keep the keyboard on the same file.
		const focused = this.el.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.path : undefined;
		this.draw(status, failed);
		if (focused !== undefined) [...this.el.querySelectorAll<HTMLElement>(".git-row")].find((row) => row.dataset.path === focused)?.focus();
	}

	private draw(status: GitStatus | null, failed: boolean) {
		if (!status) {
			this.el.replaceChildren(h("div.tree-empty", null, failed ? "変更を読み込めませんでした。しばらくすると読み直します" : "読み込み中…"));
			return;
		}
		if (!status.repo) {
			this.el.replaceChildren(h("div.tree-empty", null, "git リポジトリではありません"));
			return;
		}
		if (status.files.length === 0) {
			this.el.replaceChildren(h("div.tree-empty", null, "変更はありません"));
			return;
		}
		this.el.replaceChildren(
			h("div.search-summary", null, `${status.files.length} 件の変更`),
			...status.files.map((file) => {
				const row = h(
					"button.git-row",
					{ type: "button", "data-path": file.path, title: `${file.path} — ${LABELS[file.status]}${file.staged ? "（ステージ済み）" : ""}` },
					h("span.tree-icon", { html: iconFor(file.path) }),
					h("span.git-name", null, baseName(file.path)),
					h("span.git-dir", null, dirName(file.path)),
					// Untracked shows as "U" (as in VS Code), so a conflict ("U" in git) shows as "!".
					h(`span.git-status.git-${file.status === "?" ? "untracked" : file.status}`, null, file.status === "?" ? "U" : file.status === "U" ? "!" : file.status),
				);
				// A deleted file has no content to open, only a diff.
				row.addEventListener("click", () => this.host.openDiff(file.path));
				const openFile = () => {
					if (file.status !== "D") this.host.openFile(file.path);
				};
				row.addEventListener("dblclick", openFile);
				row.addEventListener("keydown", (event) => {
					if (event.key !== "Enter" || !event.shiftKey) return;
					event.preventDefault(); // not also the click that opens the diff
					openFile();
				});
				return row;
			}),
		);
	}
}
