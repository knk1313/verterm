// What the settings window offers: its pages and the fields on each.

import type { HookAgent, VertermConfig } from "../../shared/config";

type Section = Exclude<keyof VertermConfig, "workspace" | "keys">;

/** Where a value lives: config[section][key], or config.workspace. Checked against VertermConfig. */
export type FieldPath = { [S in Section]: [S, keyof VertermConfig[S] & string] }[Section] | ["workspace"];

/** A row that edits one value of the configuration. */
export interface ValueField {
	label: string;
	hint?: string;
	at: FieldPath;
	kind: "color" | "text" | "number" | "toggle" | "list" | "lines" | "delay" | "theme" | "choice";
	/** For "choice": the values offered, in order, each with its label. */
	options?: readonly { value: string; label: string }[];
	/** Text for an empty optional value. */
	placeholder?: string;
	min?: number;
	max?: number;
	/** A list keeps at most this many entries; more are cut off on input, with a toast. */
	maxItems?: number;
}

/** Not a setting of verTerm's: the button that registers an agent's hooks. */
export interface HooksField {
	label: string;
	hint?: string;
	kind: "hooks";
	agent: HookAgent;
}

export type Field = ValueField | HooksField;

export interface Page {
	id: string;
	title: string;
	note?: string;
	fields: Field[];
}

export const PAGES: Page[] = [
	{
		id: "appearance",
		title: "外観",
		note: "テーマを選ぶと、下の色とターミナルの16色がまとめて変わります。色を個別に変えると、どのテーマも選ばれていない状態になります。",
		fields: [
			{ label: "テーマ", hint: "ターミナルの16色を含む配色のセット", at: ["theme", "preset"], kind: "theme" },
			{ label: "アクセント", hint: "選択、フォーカス、カーソル、ボタン", at: ["theme", "accent"], kind: "color" },
			{ label: "背景", hint: "ターミナルとエディター", at: ["theme", "background"], kind: "color" },
			{ label: "サイドバーとタブ", at: ["theme", "surface"], kind: "color" },
			{ label: "メニューと入力欄", at: ["theme", "surfaceRaised"], kind: "color" },
			{ label: "境界線", at: ["theme", "border"], kind: "color" },
			{ label: "文字", at: ["theme", "text"], kind: "color" },
			{ label: "控えめな文字", at: ["theme", "textMuted"], kind: "color" },
			{ label: "ターミナルの文字", hint: "空欄なら「文字」と同じ色", at: ["terminal", "foreground"], kind: "color", placeholder: "文字と同じ" },
		],
	},
	{
		id: "terminal",
		title: "ターミナル",
		fields: [
			{ label: "フォント", hint: "エディターとコードにも使います", at: ["terminal", "fontFamily"], kind: "text" },
			{ label: "文字の大きさ", hint: "8〜32", at: ["terminal", "fontSize"], kind: "number", min: 8, max: 32 },
			{ label: "カーソルを点滅させる", at: ["terminal", "cursorBlink"], kind: "toggle" },
			{ label: "シェル", hint: "新しいターミナルから。空欄なら既定のシェル", at: ["terminal", "shell"], kind: "text", placeholder: "既定のシェル" },
			{ label: "さかのぼれる行数", hint: "100〜1000000。新しいターミナルから", at: ["terminal", "scrollback"], kind: "number", min: 100, max: 1000000 },
		],
	},
	{
		id: "files",
		title: "ファイル",
		fields: [
			{ label: "ターミナルの隣に開く", hint: "ファイルを開いてもターミナルを隠しません", at: ["preview", "openBeside"], kind: "toggle" },
			{ label: "外部の変更を自動で読み込む", hint: "エージェントが書き換えたファイルを追います", at: ["preview", "autoReload"], kind: "toggle" },
			{ label: "自動保存", hint: "入力が止まってから保存するまでのミリ秒（0〜60000）。0 でオフ", at: ["editor", "autoSaveDelay"], kind: "delay", min: 0, max: 60000 },
			{ label: "隠しファイルを表示する", at: ["explorer", "showHidden"], kind: "toggle" },
			{ label: "ツリーに出さない名前", hint: "カンマ区切り", at: ["explorer", "exclude"], kind: "list" },
		],
	},
	{
		id: "browser",
		title: "ブラウザー",
		note: "新しいブラウザーのタブには、時計と検索窓と、ここで決めたサイトのカードが出ます。検索には Google を使います。",
		fields: [
			{ label: "ショートカット", hint: "新しいタブにカードで出すサイト。カンマ区切りで3つまで（例: github.com, localhost:3000）", at: ["browser", "shortcuts"], kind: "list", maxItems: 3 },
		],
	},
	{
		id: "general",
		title: "全般",
		fields: [
			{ label: "前回の状態を復元する", hint: "ワークスペース、分割、タブ", at: ["session", "restore"], kind: "toggle" },
			{
				label: "ターミナルの文字も復元する",
				hint: "出力を ~/.verterm/scrollback に保存し、次の起動で同じタブに戻します。秘密情報も保存されることがあります。オフにすると保存した文字を消します",
				at: ["session", "restoreScrollback"],
				kind: "toggle",
			},
			{ label: "復元する行数", hint: "1つのターミナルにつき 100〜10000 行", at: ["session", "scrollbackLines"], kind: "number", min: 100, max: 10000 },
			{ label: "起動時に開くフォルダー", hint: "空欄か、存在しないフォルダーなら、ホームフォルダー（~）", at: ["workspace"], kind: "text", placeholder: "~" },
		],
	},
	{
		id: "agents",
		title: "エージェント",
		note: "Claude Code や Codex CLI の使用量と状態を、サイドバーに出します。",
		fields: [
			{ label: "AI の使用量を表示する", hint: "サイドバーの下に Claude、OpenAI Codex、GitHub Copilot の使用量を出します", at: ["usage", "show"], kind: "toggle" },
			{
				label: "使用量を畳んだときの形",
				hint: "「使用量」の見出しをクリックすると畳めます",
				at: ["usage", "compact"],
				kind: "choice",
				options: [
					{ value: "bar", label: "1行のバー" },
					{ value: "pie", label: "円グラフ" },
				],
			},
			{ label: "Claude Code の状態を表示する", hint: "実行中・入力待ち・完了をサイドバーに出します。Claude Code のフック（~/.claude/settings.json）に登録します", kind: "hooks", agent: "claude" },
			{ label: "Codex CLI の状態を表示する", hint: "実行中・入力待ち・完了をサイドバーに出します。Codex のフック（~/.codex/hooks.json）と notify（~/.codex/config.toml）に登録します。フックは Codex の /hooks で信頼すると動きます", kind: "hooks", agent: "codex" },
			{ label: "デスクトップ通知", hint: "エージェントの通知を OS の通知にも出します", at: ["notifications", "desktop"], kind: "toggle" },
			{ label: "タスクのキュー", hint: "Claude Code のターミナルに、ターンが終わるたびに次のタスクを送るキューを出します（ペインの見出しのボタン）。Windows では使えません", at: ["queue", "enabled"], kind: "toggle" },
			{ label: "既定のモデル", hint: "キューを処理し終えたら、このモデルに戻します", at: ["queue", "defaultModel"], kind: "choice", options: [
				{ value: "sonnet", label: "Sonnet" },
				{ value: "opus", label: "Opus" },
				{ value: "fable", label: "Fable" },
			] },
			{ label: "モデルを自動で選ぶ", hint: "タスクを積んだときに、LLM がモデル、文脈の扱い、スキルを選びます。判定にもプランの使用量を使います", at: ["queue", "autoJudge"], kind: "toggle" },
			{ label: "判定のモデル", hint: "claude --model に渡す名前。外れが多ければ sonnet に上げます", at: ["queue", "judgeModel"], kind: "text", placeholder: "haiku" },
			{ label: "判定が選べるスキル", hint: "1行に1つ。「送るコマンド：使う場面」の形で書きます（例: /code-review high：PR を出す前の差分の正しさ）", at: ["queue", "skills"], kind: "lines" },
		],
	},
];

/** The shortcuts page lists every action instead of fields. */
export const KEYS_PAGE = "keys";
export const KEYS_TITLE = "キーボードショートカット";
