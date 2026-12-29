// Sidebar panel: uncommitted changes against HEAD and a collapsible commit
// graph (Graph) whose commits expand to show their changed files and diffs.

import { type GitCommit, type GitCommitFile, type GitStatus, gitStatusLabel, sameJson } from "../shared/config";
import type { RootApi } from "./api";
import { badge, h, iconButton, textButton } from "./dom";
import { computeGraphLayout, renderContinuationRail, renderGraphRail } from "./git-graph";
import { iconFor, icons } from "./icons";
import { baseName, dirName } from "./paths";

export interface GitHost {
	openDiff(path: string): void;
	openCommitDiff(commit: string, shortHash: string, path: string): void;
	openFile(path: string): void;
}

const LOG_PAGE = 50;
/** The most commits the server hands over at once (gitLog in src/bun/git.ts). */
const LOG_MAX = 200;
const SPLIT_STORAGE_KEY = "verterm.gitSplitRatio";
const MIN_SPLIT_RATIO = 0.15;
const MAX_SPLIT_RATIO = 0.85;

function loadSplitRatio(): number {
	try {
		const saved = Number(localStorage.getItem(SPLIT_STORAGE_KEY));
		if (Number.isFinite(saved) && saved >= MIN_SPLIT_RATIO && saved <= MAX_SPLIT_RATIO) return saved;
	} catch {
		// ignore storage errors
	}
	return 0.5;
}

function saveSplitRatio(ratio: number) {
	try {
		localStorage.setItem(SPLIT_STORAGE_KEY, ratio.toFixed(3));
	} catch {
		// ignore storage errors
	}
}

function formatCommitDate(timestamp: number): string {
	if (!timestamp) return "";
	return new Date(timestamp).toLocaleString("ja-JP", {
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
	});
}

function statusLetter(status: GitCommitFile["status"]): string {
	return status === "?" ? "U" : status === "U" ? "!" : status;
}

function statusClass(status: GitCommitFile["status"]): string {
	return `git-${status === "?" ? "untracked" : status}`;
}

export class GitPanel {
	readonly el = h("section.side-panel.git-panel");

	private emptyEl = h("div.tree-empty");
	private changesSection: HTMLElement;
	private changesCount = badge("");
	private changesBody = h("div.git-section-body");
	private splitResizer: HTMLElement;
	private graphSection: HTMLElement;
	private graphBody = h("div.git-section-body");
	private graphRefreshBtn: HTMLButtonElement;

	private changesOpen = true;
	private graphOpen = true;
	private splitRatio = loadSplitRatio();

	private files: RootApi | null = null;
	private historyRootId: string | null = null;
	private lastStatusKey = "";
	/** What the list of changes was last drawn from (undefined: nothing yet). */
	private drawnStatus: GitStatus | null | undefined;
	private drawnFailed = false;
	private commits: GitCommit[] = [];
	private hasMore = false;
	private loadingHistory = false;
	private pendingHistoryRefresh = false;
	private historyFailed = false;
	private historyLoaded = false;
	/** Incremented only when switching workspace roots so background refreshes never discard expanded file loads. */
	private rootGen = 0;
	private loadToken = 0;

	private expanded = new Set<string>();
	private commitFiles = new Map<string, GitCommitFile[]>();
	private loadingCommit = new Set<string>();

	constructor(private host: GitHost) {
		const changesChevron = h("span.git-section-chevron", { html: icons.chevron, "aria-hidden": "true" });
		const changesToggle = h(
			"button.git-section-toggle",
			{
				type: "button",
				"aria-expanded": "true",
				onClick: () => {
					this.changesOpen = !this.changesOpen;
					this.changesSection.classList.toggle("collapsed", !this.changesOpen);
					changesToggle.setAttribute("aria-expanded", String(this.changesOpen));
					this.applySplit();
				},
			},
			changesChevron,
			h("span.git-section-title", null, "変更"),
			this.changesCount,
		);
		this.changesSection = h("div.git-section.git-changes-section", null, h("div.git-section-head", null, changesToggle), this.changesBody);

		this.splitResizer = h("div.resizer.horizontal.git-split-resizer", {
			role: "separator",
			tabindex: "0",
			"aria-orientation": "horizontal",
			"aria-label": "変更とGraphの高さ",
			title: "ドラッグで高さを調整（ダブルクリックで50/50に戻す）",
		});
		this.attachSplitResize();

		const graphChevron = h("span.git-section-chevron", { html: icons.chevron, "aria-hidden": "true" });
		const graphToggle = h(
			"button.git-section-toggle",
			{
				type: "button",
				"aria-expanded": "true",
				onClick: () => {
					this.graphOpen = !this.graphOpen;
					this.graphSection.classList.toggle("collapsed", !this.graphOpen);
					graphToggle.setAttribute("aria-expanded", String(this.graphOpen));
					this.applySplit();
					if (this.graphOpen && !this.historyLoaded && this.files) void this.refreshHistory(true);
				},
			},
			graphChevron,
			h("span.git-section-title", null, "Graph"),
		);
		this.graphRefreshBtn = iconButton(icons.refresh, "履歴を更新", () => void this.refreshHistory(true));
		this.graphSection = h("div.git-section.git-graph-section", null, h("div.git-section-head", null, graphToggle, this.graphRefreshBtn), this.graphBody);

		this.el.append(this.emptyEl, this.changesSection, this.splitResizer, this.graphSection);
		this.emptyEl.hidden = true;
		this.changesSection.hidden = true;
		this.splitResizer.hidden = true;
		this.graphSection.hidden = true;
		this.applySplit();

		// ArrowUp / ArrowDown walk every visible row across both sections.
		this.el.addEventListener("keydown", (event) => {
			if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
			const rows = [...this.el.querySelectorAll<HTMLElement>(".git-row, .git-commit, .git-commit-file")].filter((row) => row.offsetHeight > 0);
			const at = rows.indexOf(document.activeElement as HTMLElement);
			if (at < 0) return;
			event.preventDefault();
			rows[Math.max(0, Math.min(rows.length - 1, at + (event.key === "ArrowDown" ? 1 : -1)))]!.focus();
		});
	}

	/** `failed`: the last read of the status failed (as opposed to not having finished yet). */
	render(status: GitStatus | null, failed = false, files?: RootApi) {
		if (files && files.id !== this.historyRootId) {
			this.files = files;
			this.resetHistory(files.id);
		} else if (files) {
			this.files = files;
		}
		// Only when the status is another one: this is called with every redraw of the sidebar (each
		// status a terminal reports), and the status object is replaced only when it changed
		// (WorkspaceManager.refreshGit). Rows rebuilt under the pointer lost their clicks.
		if (status !== this.drawnStatus || failed !== this.drawnFailed) {
			this.drawnStatus = status;
			this.drawnFailed = failed;
			// Keep keyboard focus on the same change row across periodic refreshes.
			const focusedPath = this.changesBody.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.path : undefined;
			this.drawChanges(status, failed);
			if (focusedPath !== undefined) {
				[...this.changesBody.querySelectorAll<HTMLElement>(".git-row")].find((row) => row.dataset.path === focusedPath)?.focus({ preventScroll: true });
			}
		}
		const statusKey = status?.repo ? `${status.branch ?? ""}\0${status.refs ?? ""}\0${status.files.length}\0${status.insertions}\0${status.deletions}` : "";
		const statusChanged = statusKey !== this.lastStatusKey;
		this.lastStatusKey = statusKey;
		if (status?.repo && this.graphOpen && this.files && (!this.historyLoaded || statusChanged)) {
			void this.refreshHistory(statusChanged);
		}
	}

	/** Reload the commit graph for `files` (or the current root). */
	async refreshHistory(force = false, files?: RootApi) {
		const target = files ?? this.files;
		if (!target) return;
		if (target.id !== this.historyRootId) {
			this.files = target;
			this.resetHistory(target.id);
		}
		if (!force && (this.loadingHistory || this.historyLoaded)) return;
		if (this.loadingHistory) {
			this.pendingHistoryRefresh = true;
			return;
		}
		const token = ++this.loadToken;
		this.loadingHistory = true;
		this.pendingHistoryRefresh = false;
		this.historyFailed = false;
		this.graphRefreshBtn.classList.add("busy");
		const hadLoaded = this.historyLoaded;
		// As many as are listed now: a refresh (after every edit in the folder) must not cut off what "さらに読み込む" added.
		const wanted = Math.max(LOG_PAGE, this.commits.length);
		if (this.commits.length === 0) this.drawGraph();
		let changed = !hadLoaded;
		try {
			const history = await target.gitLog(Math.min(LOG_MAX, wanted), 0);
			while (token === this.loadToken && history.hasMore && history.commits.length < wanted) {
				const next = await target.gitLog(Math.min(LOG_MAX, wanted - history.commits.length), history.commits.length);
				const seen = new Set(history.commits.map((commit) => commit.hash));
				const added = next.commits.filter((commit) => !seen.has(commit.hash));
				history.hasMore = next.hasMore;
				history.commits.push(...added);
				if (added.length === 0) break; // a commit made while reading moved the pages: "さらに読み込む" goes on from here
			}
			if (token !== this.loadToken) return;
			if (!hadLoaded || history.hasMore !== this.hasMore || !sameJson(history.commits, this.commits)) {
				this.commits = history.commits;
				this.hasMore = history.hasMore;
				changed = true;
				// Drop cached file lists for commits no longer in view after a reset/rebase.
				const present = new Set(this.commits.map((commit) => commit.hash));
				for (const hash of [...this.expanded]) {
					if (!present.has(hash)) this.expanded.delete(hash);
				}
				for (const hash of [...this.commitFiles.keys()]) {
					if (!present.has(hash)) this.commitFiles.delete(hash);
				}
			}
			this.historyLoaded = true;
		} catch {
			if (token !== this.loadToken) return;
			this.historyFailed = true;
			changed = true;
		} finally {
			if (token === this.loadToken) {
				this.loadingHistory = false;
				this.graphRefreshBtn.classList.remove("busy");
				if (changed) this.drawGraph();
				if (this.pendingHistoryRefresh) {
					this.pendingHistoryRefresh = false;
					void this.refreshHistory(true);
				}
			}
		}
	}

	private attachSplitResize() {
		const resizer = this.splitResizer;
		resizer.addEventListener("dblclick", () => {
			this.splitRatio = 0.5;
			saveSplitRatio(this.splitRatio);
			this.applySplit();
		});
		resizer.addEventListener("keydown", (event) => {
			if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
			event.preventDefault();
			const step = event.shiftKey ? 0.1 : 0.05;
			this.splitRatio = Math.max(MIN_SPLIT_RATIO, Math.min(MAX_SPLIT_RATIO, this.splitRatio + (event.key === "ArrowDown" ? step : -step)));
			saveSplitRatio(this.splitRatio);
			this.applySplit();
		});
		resizer.addEventListener("mousedown", (down) => {
			if (down.button !== 0 || !this.changesOpen || !this.graphOpen) return;
			down.preventDefault();
			const rect = this.el.getBoundingClientRect();
			if (rect.height <= 0) return;
			resizer.classList.add("dragging");
			document.body.style.cursor = "row-resize";
			document.body.style.userSelect = "none";
			let rafId = 0;
			let pendingY: number | null = null;
			const flush = () => {
				rafId = 0;
				if (pendingY === null) return;
				const raw = (pendingY - rect.top) / rect.height;
				pendingY = null;
				this.splitRatio = Math.max(MIN_SPLIT_RATIO, Math.min(MAX_SPLIT_RATIO, raw));
				this.applySplit();
			};
			const onMove = (move: MouseEvent) => {
				if ((move.buttons & 1) === 0) return onUp();
				pendingY = move.clientY;
				if (!rafId) rafId = requestAnimationFrame(flush);
			};
			const onUp = () => {
				if (rafId) {
					cancelAnimationFrame(rafId);
					rafId = 0;
				}
				flush();
				resizer.classList.remove("dragging");
				document.body.style.cursor = "";
				document.body.style.userSelect = "";
				saveSplitRatio(this.splitRatio);
				window.removeEventListener("mousemove", onMove);
				window.removeEventListener("mouseup", onUp);
				window.removeEventListener("blur", onUp);
			};
			window.addEventListener("mousemove", onMove);
			window.addEventListener("mouseup", onUp);
			window.addEventListener("blur", onUp);
		});
	}

	private applySplit() {
		const bothVisible = !this.changesSection.hidden && !this.graphSection.hidden;
		const bothOpen = bothVisible && this.changesOpen && this.graphOpen;
		this.splitResizer.hidden = !bothOpen;
		this.splitResizer.setAttribute("aria-valuenow", String(Math.round(this.splitRatio * 100)));
		if (bothOpen) {
			this.changesSection.style.flex = `0 0 calc(${(this.splitRatio * 100).toFixed(2)}% - 1px)`;
			this.graphSection.style.flex = "1 1 0";
		} else if (this.changesOpen) {
			this.changesSection.style.flex = "1 1 0";
			this.graphSection.style.flex = "0 0 auto";
		} else if (this.graphOpen) {
			this.changesSection.style.flex = "0 0 auto";
			this.graphSection.style.flex = "1 1 0";
		} else {
			this.changesSection.style.flex = "0 0 auto";
			this.graphSection.style.flex = "0 0 auto";
		}
	}

	private async loadMore() {
		if (!this.files || this.loadingHistory || !this.hasMore) return;
		const gen = this.rootGen;
		this.loadingHistory = true;
		this.drawGraph();
		try {
			const next = await this.files.gitLog(LOG_PAGE, this.commits.length);
			if (gen !== this.rootGen) return;
			const seen = new Set(this.commits.map((commit) => commit.hash));
			for (const commit of next.commits) {
				if (!seen.has(commit.hash)) this.commits.push(commit);
			}
			this.hasMore = next.hasMore;
		} catch {
			// Keep already loaded commits visible.
		} finally {
			if (gen === this.rootGen) {
				this.loadingHistory = false;
				this.drawGraph();
				if (this.pendingHistoryRefresh) {
					this.pendingHistoryRefresh = false;
					void this.refreshHistory(true);
				}
			}
		}
	}

	private async toggleCommit(commit: GitCommit) {
		const { hash } = commit;
		if (this.expanded.has(hash)) {
			this.expanded.delete(hash);
			this.drawGraph(hash);
			return;
		}
		this.expanded.add(hash);
		if (!this.commitFiles.has(hash) && this.files && !this.loadingCommit.has(hash)) {
			const gen = this.rootGen;
			this.loadingCommit.add(hash);
			this.drawGraph(hash);
			try {
				const list = await this.files.gitCommitFiles(hash);
				if (gen !== this.rootGen) return;
				this.commitFiles.set(hash, list);
			} catch {
				if (gen !== this.rootGen) return;
				this.commitFiles.set(hash, []);
			} finally {
				this.loadingCommit.delete(hash);
				if (gen === this.rootGen) this.drawGraph(hash);
			}
			return;
		}
		this.drawGraph(hash);
	}

	private resetHistory(rootId: string) {
		this.rootGen++;
		this.loadToken++;
		this.historyRootId = rootId;
		this.lastStatusKey = "";
		this.commits = [];
		this.hasMore = false;
		this.loadingHistory = false;
		this.pendingHistoryRefresh = false;
		this.historyFailed = false;
		this.historyLoaded = false;
		this.expanded.clear();
		this.commitFiles.clear();
		this.loadingCommit.clear();
		this.graphRefreshBtn.classList.remove("busy");
	}

	private drawChanges(status: GitStatus | null, failed: boolean) {
		if (!status) {
			this.emptyEl.textContent = failed ? "変更を読み込めません" : "読み込み中…";
			this.emptyEl.hidden = false;
			this.changesSection.hidden = true;
			this.graphSection.hidden = true;
			this.applySplit();
			return;
		}
		if (!status.repo) {
			this.emptyEl.textContent = "git リポジトリではありません";
			this.emptyEl.hidden = false;
			this.changesSection.hidden = true;
			this.graphSection.hidden = true;
			this.applySplit();
			return;
		}
		this.emptyEl.hidden = true;
		this.changesSection.hidden = false;
		this.graphSection.hidden = false;
		this.applySplit();
		this.changesCount.textContent = String(status.files.length);
		this.changesCount.hidden = status.files.length === 0;

		if (status.files.length === 0) {
			this.changesBody.replaceChildren(h("div.git-empty-inline", null, "変更はありません"));
			return;
		}
		this.changesBody.replaceChildren(
			...status.files.map((file) => {
				const row = h(
					"button.git-row",
					{ type: "button", "data-path": file.path, title: `${file.path} — ${gitStatusLabel(file.status)}${file.staged ? "（ステージ済み）" : ""}` },
					h("span.tree-icon", { html: iconFor(file.path) }),
					h("span.git-name", null, baseName(file.path)),
					h("span.git-dir", null, dirName(file.path)),
					// Untracked shows as "U" (as in VS Code), so a conflict ("U" in git) shows as "!".
					h(`span.git-status.${statusClass(file.status)}`, null, statusLetter(file.status)),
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

	private drawGraph(focusCommit?: string) {
		const active = this.graphBody.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null;
		const keepCommit = focusCommit ?? active?.dataset.commit;
		const keepPath = focusCommit ? undefined : active?.dataset.path;

		if (this.commits.length === 0) {
			const message = this.loadingHistory
				? "読み込み中…"
				: this.historyFailed
					? "履歴を読み込めませんでした"
					: "コミット履歴がありません";
			this.graphBody.replaceChildren(h("div.git-empty-inline", null, message));
			return;
		}

		const layout = computeGraphLayout(this.commits);
		const nodes: HTMLElement[] = [];

		for (const graphRow of layout.rows) {
			const { commit } = graphRow;
			const isHead = commit.refs.some((ref) => ref.kind === "head");
			const isExpanded = this.expanded.has(commit.hash);
			const tooltip = `${commit.subject}\n${commit.shortHash} — ${commit.author}${commit.timestamp ? ` (${formatCommitDate(commit.timestamp)})` : ""}`;

			const headRef = commit.refs.find((ref) => ref.kind === "head");
			const localBranches = commit.refs.filter((ref) => ref.kind === "branch");
			const remoteRefs = commit.refs.filter((ref) => ref.kind === "remote");
			const tagRefs = commit.refs.filter((ref) => ref.kind === "tag");

			const laneClass = `git-lane-${graphRow.color}`;
			// Collapse matching remote branch (e.g. origin/main next to main) into a compact cloud chip.
			const localNames = new Set([headRef?.name, ...localBranches.map((ref) => ref.name)].filter(Boolean));
			const badges: HTMLElement[] = [];
			if (headRef) {
				badges.push(h(`span.git-ref.head.${laneClass}`, { title: `HEAD -> ${headRef.name}` }, h("span.git-ref-check", null, "✓"), h("span.git-ref-label", null, headRef.name)));
			}
			for (const ref of localBranches) {
				badges.push(h(`span.git-ref.branch.${laneClass}`, { title: ref.name }, h("span.git-ref-label", null, ref.name)));
			}
			for (const ref of remoteRefs) {
				const short = ref.name.slice(ref.name.indexOf("/") + 1);
				if (localNames.has(short)) {
					badges.push(h(`span.git-ref.remote.icon-only.${laneClass}`, { title: ref.name, html: icons.cloud }));
				} else {
					badges.push(h(`span.git-ref.remote.${laneClass}`, { title: ref.name }, h("span.git-ref-icon", { html: icons.cloud }), h("span.git-ref-label", null, ref.name)));
				}
			}
			for (const ref of tagRefs) {
				badges.push(h("span.git-ref.tag", { title: `tag: ${ref.name}` }, h("span.git-ref-label", null, ref.name)));
			}

			const rowEl = h(
				`button.git-commit${isHead ? ".head" : ""}${isExpanded ? ".expanded" : ""}`,
				{
					type: "button",
					"data-commit": commit.hash,
					"aria-expanded": String(isExpanded),
					title: tooltip,
				},
				renderGraphRail(graphRow, isHead),
				badges.length > 0 ? h("span.git-refs", null, ...badges) : null,
				h("span.git-commit-subject", null, commit.subject || commit.shortHash),
			);
			rowEl.addEventListener("click", () => void this.toggleCommit(commit));
			nodes.push(rowEl);

			if (isExpanded) {
				if (this.loadingCommit.has(commit.hash)) {
					nodes.push(
						h(
							"div.git-commit-meta",
							null,
							renderContinuationRail(graphRow),
							h("span.git-commit-note", null, "読み込み中…"),
						),
					);
				} else {
					const files = this.commitFiles.get(commit.hash) ?? [];
					if (files.length === 0) {
						nodes.push(
							h(
								"div.git-commit-meta",
								null,
								renderContinuationRail(graphRow),
								h("span.git-commit-note", null, "変更されたファイルはありません"),
							),
						);
					} else {
						for (const file of files) {
							const fileRow = h(
								"button.git-commit-file",
								{
									type: "button",
									"data-commit": commit.hash,
									"data-path": file.path,
									title: `${file.oldPath ? `${file.oldPath} → ` : ""}${file.path} — ${gitStatusLabel(file.status)} (${commit.shortHash})`,
								},
								renderContinuationRail(graphRow),
								h("span.tree-icon", { html: iconFor(file.path) }),
								h("span.git-name", null, baseName(file.path)),
								h("span.git-dir", null, dirName(file.path)),
								h(`span.git-status.${statusClass(file.status)}`, null, statusLetter(file.status)),
							);
							fileRow.addEventListener("click", () => this.host.openCommitDiff(commit.hash, commit.shortHash, file.path));
							const openFile = () => {
								if (file.status !== "D") this.host.openFile(file.path);
							};
							fileRow.addEventListener("dblclick", openFile);
							fileRow.addEventListener("keydown", (event) => {
								if (event.key !== "Enter" || !event.shiftKey) return;
								event.preventDefault();
								openFile();
							});
							nodes.push(fileRow);
						}
					}
				}
			}
		}

		if (this.hasMore) {
			const more = textButton(this.loadingHistory ? "読み込み中…" : "さらに読み込む", () => void this.loadMore(), { className: "git-load-more", attrs: { disabled: this.loadingHistory } });
			nodes.push(more);
		}

		this.graphBody.replaceChildren(...nodes);

		if (keepCommit) {
			const target = keepPath
				? [...this.graphBody.querySelectorAll<HTMLElement>(".git-commit-file")].find((el) => el.dataset.commit === keepCommit && el.dataset.path === keepPath)
				: [...this.graphBody.querySelectorAll<HTMLElement>(".git-commit")].find((el) => el.dataset.commit === keepCommit);
			target?.focus({ preventScroll: true });
		}
	}
}
