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
	/** The value can be long (a font list, a path): its box gets the row's full width. See rowLayout. */
	long?: boolean;
}

/** Not a setting of verTerm's: the button that registers an agent's hooks. */
export interface HooksField {
	label: string;
	hint?: string;
	kind: "hooks";
	agent: HookAgent;
}

export type Field = ValueField | HooksField;

/**
 * How a field's row is laid out, from how much it holds:
 *   "inline": the label at the left, the control at the right (a switch, a
 *             choice, a number, a short name). The control drops under the
 *             label when the window is too narrow for both.
 *   "stack":  the label above, the control below at the row's full width
 *             (several lines, a list, a long text), so neither squeezes the other.
 */
export const rowLayout = (field: Field): "inline" | "stack" =>
	field.kind === "lines" || field.kind === "list" || (field.kind !== "hooks" && field.long === true) ? "stack" : "inline";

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
		fields: [
			{ label: "テーマ", at: ["theme", "preset"], kind: "theme" },
			{ label: "アクセント", at: ["theme", "accent"], kind: "color" },
			{ label: "背景", at: ["theme", "background"], kind: "color" },
			{ label: "サイドバーとタブ", at: ["theme", "surface"], kind: "color" },
			{ label: "メニューと入力欄", at: ["theme", "surfaceRaised"], kind: "color" },
			{ label: "境界線", at: ["theme", "border"], kind: "color" },
			{ label: "文字", at: ["theme", "text"], kind: "color" },
			{ label: "控えめな文字", at: ["theme", "textMuted"], kind: "color" },
			{ label: "ターミナルの文字", at: ["terminal", "foreground"], kind: "color", placeholder: "文字と同じ" },
		],
	},
	{
		id: "terminal",
		title: "ターミナル",
		fields: [
			{ label: "フォント", at: ["terminal", "fontFamily"], kind: "text", long: true },
			{ label: "文字の大きさ", at: ["terminal", "fontSize"], kind: "number", min: 8, max: 32 },
			{ label: "カーソルの点滅", at: ["terminal", "cursorBlink"], kind: "toggle" },
			{
				label: "Option を Alt として使う",
				hint: "macOS で、Option+文字を ESC と文字として送ります（単語の移動など）。オフのときは、Option で入る文字（å など）を入力します。",
				at: ["terminal", "optionAsAlt"],
				kind: "toggle",
			},
			{ label: "シェル", at: ["terminal", "shell"], kind: "text", placeholder: "既定のシェル", long: true },
			{ label: "さかのぼれる行数", at: ["terminal", "scrollback"], kind: "number", min: 100, max: 1000000 },
		],
	},
	{
		id: "files",
		title: "ファイル",
		fields: [
			{ label: "ターミナルの隣に開く", at: ["preview", "openBeside"], kind: "toggle" },
			{ label: "外部の変更の読み込み", at: ["preview", "autoReload"], kind: "toggle" },
			{ label: "自動保存までのミリ秒", hint: "0にすると、自動保存しません。", at: ["editor", "autoSaveDelay"], kind: "delay", min: 0, max: 60000 },
			{ label: "隠しファイルの表示", at: ["explorer", "showHidden"], kind: "toggle" },
			{ label: "ツリーに出さない名前", hint: "カンマで区切って入力します。", at: ["explorer", "exclude"], kind: "list" },
			{ label: "TeX を保存したら組む", hint: ".tex を保存したとき、またはディスク上で書き換わったときに組み、隣の PDF を更新します。", at: ["tex", "build"], kind: "toggle" },
			{ label: "TeX のビルドのコマンド", hint: "ファイル名を最後の引数として足して、ファイルのあるフォルダーで実行します。シェルは通しません。", at: ["tex", "command"], kind: "text", long: true, placeholder: "lualatex -interaction=nonstopmode -synctex=1" },
		],
	},
	{
		id: "browser",
		title: "ブラウザー",
		fields: [
			{ label: "ショートカット", hint: "カンマで区切って、3つまで入力できます。", at: ["browser", "shortcuts"], kind: "list", maxItems: 3, placeholder: "github.com, localhost:3000" },
		],
	},
	{
		id: "general",
		title: "全般",
		fields: [
			{ label: "前回の状態の復元", at: ["session", "restore"], kind: "toggle" },
			{
				label: "ターミナルの文字の復元",
				hint: "画面に出たパスワードなども保存されます。オフにすると、保存した文字を消します。",
				at: ["session", "restoreScrollback"],
				kind: "toggle",
			},
			{ label: "復元する行数", at: ["session", "scrollbackLines"], kind: "number", min: 100, max: 10000 },
			{ label: "起動時に開くフォルダー", at: ["workspace"], kind: "text", placeholder: "~", long: true },
		],
	},
	{
		id: "agents",
		title: "エージェント",
		fields: [
			{ label: "AI の使用量", at: ["usage", "show"], kind: "toggle" },
			{
				label: "畳んだ使用量の形",
				at: ["usage", "compact"],
				kind: "choice",
				options: [
					{ value: "bar", label: "1行のバー" },
					{ value: "pie", label: "円グラフ" },
				],
			},
			{ label: "Claude Code の状態", hint: "~/.claude/settings.json にフックを追加します。", kind: "hooks", agent: "claude" },
			{ label: "Codex CLI の状態", hint: "登録したら、Codex の /hooks で verTerm のフックを許可してください。", kind: "hooks", agent: "codex" },
			{ label: "デスクトップ通知", at: ["notifications", "desktop"], kind: "toggle" },
			{ label: "タスクのキュー", hint: "Windows では使えません。", at: ["queue", "enabled"], kind: "toggle" },
			{ label: "既定のモデル", at: ["queue", "defaultModel"], kind: "choice", options: [
				{ value: "sonnet", label: "Sonnet" },
				{ value: "opus", label: "Opus" },
				{ value: "fable", label: "Fable" },
			] },
			{ label: "モデルの自動選択", hint: "モデルを選ぶときにも、プランの使用量を消費します。", at: ["queue", "autoJudge"], kind: "toggle" },
			{ label: "判定のモデル", at: ["queue", "judgeModel"], kind: "text", placeholder: "haiku" },
			{ label: "判定で選べるスキル", hint: "1行に1つずつ、/コマンド：使う場面 の形で入力します。", at: ["queue", "skills"], kind: "lines" },
			{
				label: "直接の入力もモデルを選ぶ",
				hint: "Claude Code に打ち込んだプロンプトも判定し、違うモデルなら切り替えてから送り直します。判定の数秒は送信を待ちます。Claude Code の状態の表示と、使用率の表示（ステータスライン）の登録が要ります。Windows では使えません。",
				at: ["queue", "directJudge"],
				kind: "toggle",
			},
			{ label: "判定しない短い入力", hint: "この文字数より短いプロンプトは判定しません。", at: ["queue", "directMinChars"], kind: "number", min: 1, max: 1000 },
		],
	},
];

/** The shortcuts page lists every action instead of fields. */
export const KEYS_PAGE = "keys";
export const KEYS_TITLE = "キーボードショートカット";
