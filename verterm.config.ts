// verTerm の既定設定。ここを書き換えて再ビルドするか、
// ~/.verterm/config.json に同じ形の JSON（一部だけでも可）を置くと上書きできます。
import { defineConfig } from "./src/shared/config";
import { THEMES } from "./src/shared/themes";

export default defineConfig({
	workspace: null,
	// 配色。設定画面でテーマを切り替えられます（一覧は src/shared/themes.ts）。
	theme: THEMES[0]!.colors,
	terminal: {
		shell: null,
		shellArgs: null,
		foreground: null, // 例: "#39FF14" にすると文字も緑になります
		fontFamily:
			'"JetBrains Mono", "SF Mono", Menlo, "Cascadia Mono", Consolas, monospace',
		fontSize: 13,
		scrollback: 10000,
		cursorBlink: true,
		// macOS: Option+文字を ESC と文字として送る（Alt として使う）。オフなら Option で入る文字（å、¥ など）を入力する
		optionAsAlt: false,
	},
	explorer: {
		exclude: [".git", ".DS_Store", "node_modules", ".hutch", ".cottontail-tmp"],
		showHidden: true,
	},
	preview: {
		autoReload: true,
		maxTextBytes: 2_000_000,
		openBeside: true,
	},
	editor: {
		autoSaveDelay: false, // 例: 1000 にすると、入力が1秒止まるたびに保存します
	},
	tex: {
		// .tex を保存したとき、またはディスク上で書き換わったときに組み、隣の PDF を更新する
		build: true,
		// ビルドのコマンド。ファイル名は最後の引数として足す（例: "latexmk -lualatex"）
		command: "lualatex -interaction=nonstopmode -synctex=1",
	},
	session: {
		restore: true,
		// ターミナルの文字も保存して戻すか。出力には秘密情報が含まれ得るため、既定ではオフ
		restoreScrollback: false,
		scrollbackLines: 1000, // 1つのターミナルにつき保存する行数（最大 10000）
		// 終了したときに動いていた Claude Code と Codex の会話を、戻したタブで再開するか。
		// "ask" はボタンを出す、"auto" は再開のコマンドを打つ、"off" は何もしない
		resumeAgents: "ask",
	},
	notifications: {
		desktop: true,
	},
	browser: {
		// 新しいブラウザーのタブに、カードで出すサイト（3つまで）
		shortcuts: ["github.com", "google.com", "localhost:3000"],
	},
	usage: {
		show: true,
		// サイドバーの「使用量」を畳んでいるか（見出しのクリックで切り替わる）
		collapsed: false,
		// 畳んだときの形: "bar"（1行のバー）か "pie"（円グラフ）
		compact: "bar",
	},
	conversation: {
		// Claude Code を動かすと、ターミナルの上に会話を読みやすく描く。オフなら、切り替えたときだけ
		auto: true,
	},
	statusBar: {
		show: true,
	},
	// タブ・ペイン・グループ・ワークスペースの順（内側から外側）。Windows/Linux での読み替えは src/shared/config.ts を参照。
	// 切り替えは ⌃⌘＋矢印、並べ替えは ⌃⌘⇧＋矢印で、向きは画面での並び（グループは縦、ワークスペースは横）に合わせる。
	// 同じキーに読み替わる割り当ては先に書いたほうが効くので、この順番を変えない（docs/platforms.md）。
	keys: {
		newTab: ["cmd+t"],
		closeTab: ["cmd+w"],
		nextTab: ["cmd+shift+]", "ctrl+tab"],
		prevTab: ["cmd+shift+[", "ctrl+shift+tab"],
		splitRight: ["cmd+d"],
		splitDown: ["cmd+shift+d"],
		focusLeft: ["alt+cmd+left"],
		focusRight: ["alt+cmd+right"],
		focusUp: ["alt+cmd+up"],
		focusDown: ["alt+cmd+down"],
		// グループ（左の行）は ⌃⌘、ワークスペースは ⌘⇧ を、タブの ⌘T・⌘W に足す。
		// Windows/Linux では ⌃⌘W が先の closeTab と同じ Ctrl+Shift+W になり、closeTab が使う。
		newGroup: ["ctrl+cmd+n"],
		closeGroup: ["ctrl+cmd+w"],
		// Windows/Linux では Ctrl+Shift+↑ / ↓ になり、ターミナルの中のアプリには届かなくなる
		nextGroup: ["ctrl+cmd+down", "ctrl+cmd+]"],
		prevGroup: ["ctrl+cmd+up", "ctrl+cmd+["],
		moveGroupUp: ["ctrl+cmd+shift+up"],
		moveGroupDown: ["ctrl+cmd+shift+down"],
		// ワークスペース（上のタブ）。新しいフォルダーは openFolder（⌘O）で開く。
		newWorkspace: ["cmd+shift+n"],
		// macOS だけのキー。Windows/Linux では Ctrl+Shift+Alt+N になり、先の newWorkspace が使う。
		newTask: ["ctrl+cmd+shift+n"],
		cleanWorktrees: [],
		newParent: [],
		closeWorkspace: ["cmd+shift+w"],
		nextWorkspace: ["ctrl+cmd+right"],
		prevWorkspace: ["ctrl+cmd+left"],
		moveWorkspaceLeft: ["ctrl+cmd+shift+left"],
		moveWorkspaceRight: ["ctrl+cmd+shift+right"],
		toggleSidebar: ["cmd+b"],
		toggleFilePanel: ["cmd+shift+e"],
		openFolder: ["cmd+o"],
		quickOpen: ["cmd+p"],
		searchFiles: ["cmd+shift+f"],
		find: ["cmd+f"],
		jumpToUnread: ["cmd+shift+u"],
		jumpAnywhere: ["cmd+j"],
		toggleNotifications: ["cmd+i"],
		openBrowser: ["cmd+shift+l"],
		focusTerminal: ["ctrl+`"],
		commandPalette: ["cmd+shift+p"],
		zoomIn: ["cmd+="],
		zoomOut: ["cmd+-"],
		zoomReset: ["cmd+0"],
		clearTerminal: ["cmd+k"],
		toggleConversation: ["cmd+shift+j"],
		openSettings: ["cmd+,"],
	},
});
