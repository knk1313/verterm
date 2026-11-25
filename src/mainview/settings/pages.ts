// What the settings window offers: its pages and the fields on each.

import type { GreenConfig } from "../../shared/config";

type Section = Exclude<keyof GreenConfig, "workspace" | "keys">;

export interface Field {
	label: string;
	hint?: string;
	/** Where the value lives: config[section][key]. */
	at: [Section, string] | ["workspace"];
	kind: "color" | "text" | "number" | "toggle" | "list" | "delay" | "theme" | "hooks";
	/** Text for an empty optional value. */
	placeholder?: string;
	min?: number;
	max?: number;
}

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
			{ label: "文字の大きさ", at: ["terminal", "fontSize"], kind: "number", min: 8, max: 32 },
			{ label: "カーソルを点滅させる", at: ["terminal", "cursorBlink"], kind: "toggle" },
			{ label: "シェル", hint: "新しいターミナルから。空欄なら既定のシェル", at: ["terminal", "shell"], kind: "text", placeholder: "既定のシェル" },
			{ label: "さかのぼれる行数", hint: "新しいターミナルから", at: ["terminal", "scrollback"], kind: "number", min: 100, max: 1000000 },
		],
	},
	{
		id: "files",
		title: "ファイル",
		fields: [
			{ label: "ターミナルの隣に開く", hint: "ファイルを開いてもターミナルを隠しません", at: ["preview", "openBeside"], kind: "toggle" },
			{ label: "外部の変更を自動で読み込む", hint: "エージェントが書き換えたファイルを追います", at: ["preview", "autoReload"], kind: "toggle" },
			{ label: "自動保存", hint: "入力が止まってから保存するまでのミリ秒。0 でオフ", at: ["editor", "autoSaveDelay"], kind: "delay", min: 0, max: 60000 },
			{ label: "隠しファイルを表示する", at: ["explorer", "showHidden"], kind: "toggle" },
			{ label: "ツリーに出さない名前", hint: "カンマ区切り", at: ["explorer", "exclude"], kind: "list" },
		],
	},
	{
		id: "general",
		title: "全般",
		fields: [
			{ label: "前回の状態を復元する", hint: "ワークスペース、分割、タブ", at: ["session", "restore"], kind: "toggle" },
			{ label: "起動時に開くフォルダー", hint: "空欄なら前回のフォルダー", at: ["workspace"], kind: "text", placeholder: "前回のフォルダー" },
			{ label: "AI の使用量を表示する", hint: "サイドバーの下に Claude、OpenAI Codex、GitHub Copilot の使用量を出します", at: ["usage", "show"], kind: "toggle" },
			{ label: "Claude Code の状態を表示する", hint: "実行中・入力待ち・完了をサイドバーに出します。Claude Code のフック（~/.claude/settings.json）に登録します", at: ["usage", "show"], kind: "hooks" },
			{ label: "デスクトップ通知", hint: "エージェントの通知を OS の通知にも出します", at: ["notifications", "desktop"], kind: "toggle" },
		],
	},
];

/** The shortcuts page lists every action instead of fields. */
export const KEYS_PAGE = "keys";
export const KEYS_TITLE = "キーボードショートカット";
