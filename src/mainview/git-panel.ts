// Sidebar panel: files changed against HEAD. Click a file to see its diff.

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

	constructor(private host: GitHost) {}

	/** `failed`: the last read of the status failed (as opposed to not having finished yet). */
	render(status: GitStatus | null, failed = false) {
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
					"div.git-row",
					{ title: `${file.path} — ${LABELS[file.status]}${file.staged ? "（ステージ済み）" : ""}` },
					h("span.tree-icon", { html: iconFor(file.path) }),
					h("span.git-name", null, baseName(file.path)),
					h("span.git-dir", null, dirName(file.path)),
					h(`span.git-status.git-${file.status === "?" ? "untracked" : file.status}`, null, file.status === "?" ? "U" : file.status),
				);
				// A deleted file has no content to open, only a diff.
				row.addEventListener("click", () => this.host.openDiff(file.path));
				row.addEventListener("dblclick", () => {
					if (file.status !== "D") this.host.openFile(file.path);
				});
				return row;
			}),
		);
	}
}
