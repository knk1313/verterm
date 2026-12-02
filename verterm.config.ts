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
	queue: {
		// Claude Code のターミナルに、タスクのキューを出す（macOS と Linux）
		enabled: true,
		// タスクを積んだときに、LLM がモデル・文脈・スキルを選ぶ
		autoJudge: true,
		// 判定に使うモデル（claude --model に渡す名前）
		judgeModel: "haiku",
		// キューを処理し終えたら戻すモデル
		defaultModel: "opus",
		// 判定が選べるスキル。1行に「送るコマンド：使う場面」
		skills: ["/code-review：PR を出す前の差分の正しさのレビュー", "/security-review：PR を出す前の差分のセキュリティのレビュー"],
		// Claude Code に直接打ち込んだプロンプトも判定し、違うモデルなら切り替えてから送る
		directJudge: false,
		// これより短い入力（文字数）は判定しない
		directMinChars: 20,
	},
	// cmux と同じ割り当て。Windows/Linux での読み替えは src/shared/config.ts を参照。
	keys: {
		newWorkspace: ["cmd+n"],
		closeWorkspace: ["cmd+shift+w"],
		nextWorkspace: ["ctrl+cmd+]"],
		prevWorkspace: ["ctrl+cmd+["],
		// Windows/Linux では Ctrl+Shift+↑ / ↓ になり、ターミナルの中のアプリには届かなくなる
		moveWorkspaceUp: ["ctrl+cmd+up"],
		moveWorkspaceDown: ["ctrl+cmd+down"],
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
		toggleSidebar: ["cmd+b"],
		toggleFilePanel: ["cmd+shift+e"],
		openFolder: ["cmd+o"],
		quickOpen: ["cmd+p"],
		searchFiles: ["cmd+shift+f"],
		find: ["cmd+f"],
		jumpToUnread: ["cmd+shift+u"],
		toggleNotifications: ["cmd+i"],
		openBrowser: ["cmd+shift+l"],
		focusTerminal: ["ctrl+`"],
		commandPalette: ["cmd+shift+p"],
		zoomIn: ["cmd+="],
		zoomOut: ["cmd+-"],
		zoomReset: ["cmd+0"],
		clearTerminal: ["cmd+k"],
		openSettings: ["cmd+,"],
	},
});
