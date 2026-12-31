// Sample data for the component canvas. Everything here is made up: no real
// repository, account or usage figure. Shared by the page and the mock API
// (server.ts), so it must not touch the DOM.

import type { GitCommit, GitCommitFile, GitHistory, GitStatus, KeyAction, UsageReport } from "../src/shared/config";

const HOUR = 3_600_000;

/** What the mock /api/usage returns: one provider per kind of meter the panel draws. */
export function sampleUsage(now: number): UsageReport {
	return {
		fetchedAt: now,
		providers: [
			{
				id: "claude",
				name: "Claude",
				plan: "Max",
				meters: [
					{ label: "5時間", usedPercent: 42, detail: "42%", resetsAt: now + 2 * HOUR + 15 * 60_000 },
					{ label: "週", usedPercent: 81, detail: "81%", resetsAt: now + 3 * 24 * HOUR },
				],
				note: null,
			},
			{
				id: "openai",
				name: "OpenAI Codex",
				plan: "Plus",
				meters: [{ label: "5時間", usedPercent: null, detail: "12 回", resetsAt: null }],
				note: null,
				source: "Codex CLI の記録（サンプル）",
			},
			{
				id: "copilot",
				name: "GitHub Copilot",
				plan: "Pro",
				meters: [{ label: "プレミアム", usedPercent: 100, detail: "300 / 300", resetsAt: now + 9 * 24 * HOUR }],
				note: null,
			},
			{ id: "antigravity", name: "Antigravity", plan: null, meters: [], note: "agy コマンドが見つかりません（サンプル）" },
		],
	};
}

/** Names of the shortcut actions, as the app's command palette shows them (src/mainview/index.ts keeps its own copy). */
export const ACTION_TITLES: Record<KeyAction, string> = {
	newGroup: "新しいグループ",
	closeGroup: "グループを閉じる",
	nextGroup: "次のグループ",
	prevGroup: "前のグループ",
	moveGroupUp: "グループを上へ移動",
	moveGroupDown: "グループを下へ移動",
	newWorkspace: "新しいワークスペース",
	closeWorkspace: "ワークスペースを閉じる",
	nextWorkspace: "次のワークスペース",
	prevWorkspace: "前のワークスペース",
	moveWorkspaceLeft: "ワークスペースを左へ移動",
	moveWorkspaceRight: "ワークスペースを右へ移動",
	newTab: "新しいターミナル",
	closeTab: "タブを閉じる",
	nextTab: "次のタブ",
	prevTab: "前のタブ",
	splitRight: "右に分割",
	splitDown: "下に分割",
	focusLeft: "左のペインへ移動",
	focusRight: "右のペインへ移動",
	focusUp: "上のペインへ移動",
	focusDown: "下のペインへ移動",
	toggleSidebar: "グループ一覧の表示を切り替える",
	toggleFilePanel: "ファイルパネルの表示を切り替える",
	openFolder: "フォルダーを開く",
	quickOpen: "ファイルを名前で開く",
	searchFiles: "全文検索",
	find: "このタブの中を検索",
	jumpToUnread: "最新の未読通知へ移動",
	jumpAnywhere: "どこへでもジャンプ",
	toggleNotifications: "通知の一覧",
	openBrowser: "ブラウザーを右に開く",
	focusTerminal: "ターミナルにフォーカス",
	commandPalette: "コマンドパレット",
	zoomIn: "拡大",
	zoomOut: "縮小",
	zoomReset: "拡大率を元に戻す",
	clearTerminal: "ターミナルの画面を消去",
	toggleConversation: "会話の表示とターミナルを切り替える",
	openSettings: "設定",
	newTask: "作業ツリーで新しいタスク",
	cleanWorktrees: "作業ツリーを片付ける",
	newParent: "親エージェントを始める",
};

/** Files of a made-up project, for quick open. */
export const SAMPLE_FILES = [
	"README.md",
	"package.json",
	"docs/guide.md",
	"docs/diagram.png",
	"docs/spec.pdf",
	"src/index.ts",
	"src/server/routes.ts",
	"src/server/session.ts",
	"src/ui/button.ts",
	"src/ui/dialog.ts",
	"tests/routes.test.ts",
];

export const GIT_CHANGES: GitStatus = {
	repo: true,
	branch: "feat/search",
	refs: "a1b2c3d",
	files: [
		{ path: "src/server/routes.ts", status: "M", staged: false },
		{ path: "src/server/search.ts", status: "A", staged: true },
		{ path: "src/legacy/old-search.ts", status: "D", staged: false },
		{ path: "src/ui/results.ts", status: "R", staged: true },
		{ path: "src/ui/dialog.ts", status: "U", staged: false },
		{ path: "notes/todo.md", status: "?", staged: false },
	],
	insertions: 128,
	deletions: 37,
};

export const GIT_CLEAN: GitStatus = { repo: true, branch: "main", refs: "f00ba47", files: [], insertions: 0, deletions: 0 };

export const GIT_NOT_REPO: GitStatus = { repo: false, branch: null, refs: null, files: [], insertions: 0, deletions: 0 };

const DAY = 24 * HOUR;
const BASE = Date.UTC(2026, 10, 20, 9, 0);

/** A short history with a side branch merged back, so the graph draws more than one lane. */
export const GIT_COMMITS: GitCommit[] = [
	{ hash: "a1b2c3d4", shortHash: "a1b2c3d", parents: ["b2c3d4e5", "e5f6a7b8"], subject: "検索の結果を並べ替えられるようにする", author: "Sample Author", timestamp: BASE + 6 * DAY, refs: [{ name: "feat/search", kind: "head" }, { name: "origin/feat/search", kind: "remote" }] },
	{ hash: "e5f6a7b8", shortHash: "e5f6a7b", parents: ["c3d4e5f6"], subject: "結果の一覧に件数を出す", author: "Another Author", timestamp: BASE + 5 * DAY, refs: [] },
	{ hash: "b2c3d4e5", shortHash: "b2c3d4e", parents: ["c3d4e5f6"], subject: "検索の API を足す", author: "Sample Author", timestamp: BASE + 4 * DAY, refs: [] },
	{ hash: "c3d4e5f6", shortHash: "c3d4e5f", parents: ["d4e5f6a7"], subject: "画面の骨組みを作る", author: "Sample Author", timestamp: BASE + 2 * DAY, refs: [{ name: "v0.1.0", kind: "tag" }, { name: "main", kind: "branch" }] },
	{ hash: "d4e5f6a7", shortHash: "d4e5f6a", parents: ["00000019"], subject: "設定の読み込みを足す", author: "Sample Author", timestamp: BASE, refs: [] },
	// Older, linear history: enough rows that the graph scrolls inside its panel.
	...Array.from({ length: 20 }, (_, index): GitCommit => {
		const n = 19 - index;
		const hash = String(n).padStart(8, "0");
		return { hash, shortHash: hash.slice(0, 7), parents: n > 0 ? [String(n - 1).padStart(8, "0")] : [], subject: n > 0 ? `準備 ${n}` : "最初のコミット", author: "Sample Author", timestamp: BASE - (20 - n) * HOUR, refs: [] };
	}),
];

export const GIT_HISTORY: GitHistory = { repo: true, commits: GIT_COMMITS, hasMore: false };

export const GIT_COMMIT_FILES: GitCommitFile[] = [
	{ path: "src/server/search.ts", status: "A" },
	{ path: "src/ui/results.ts", status: "R", oldPath: "src/ui/list.ts" },
	{ path: "src/server/routes.ts", status: "M" },
];
