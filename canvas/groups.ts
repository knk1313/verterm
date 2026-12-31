// What the canvas shows: groups of examples of the app's own components.
// Each example builds the real component through its public API, with sample
// data (fixtures.ts) and callbacks that only report what they would have done.
// Reads the components make go to the mock API of server.ts; writes are refused there.

import type { HookAgent, KeyAction, UsageCompactStyle, VertermConfig } from "../src/shared/config";
import type { RootApi } from "../src/mainview/api";
import { bannerParts, h, iconButton } from "../src/mainview/dom";
import { createFindBar } from "../src/mainview/findbar";
import { GitPanel } from "../src/mainview/git-panel";
import { icons } from "../src/mainview/icons";
import type { TabView } from "../src/mainview/layout";
import { NotificationCenter } from "../src/mainview/notifications";
import { contextMenu, type MenuItem, toast } from "../src/mainview/overlay";
import { commandPalette, quickOpen } from "../src/mainview/palette";
import { fieldControls, keyRow, row, type SettingsEditor, themeCards } from "../src/mainview/settings/controls";
import { type Field, PAGES, rowLayout } from "../src/mainview/settings/pages";
import { formatChord } from "../src/mainview/shortcuts";
import { setupUsage } from "../src/mainview/usage";
import verterm from "../verterm.config";
import { ACTION_TITLES, GIT_CHANGES, GIT_CLEAN, GIT_COMMIT_FILES, GIT_HISTORY, GIT_NOT_REPO, SAMPLE_FILES } from "./fixtures";

export interface ExampleContext {
	/** Show what a callback of the preview was asked to do (the canvas opens nothing). */
	log(text: string): void;
}

export interface Example {
	label: string;
	render(context: ExampleContext): HTMLElement;
}

export interface Group {
	id: string;
	title: string;
	/** Example slots per row (equal widths). */
	columns: number;
	/** Spans both columns of the canvas. */
	wide?: boolean;
	examples: Example[];
}

const isMac = /Mac/.test(navigator.platform);
const trigger = (label: string, run: () => void) => h("button.cv-trigger", { type: "button", onClick: run }, label);

// ── Icon buttons ─────────────────────────────────────

/** Icons shown side by side (content, not a variant: the button is the same). */
const ICON_SAMPLES = ["plus", "close", "refresh", "search", "splitRight", "splitDown", "bell", "gear", "external", "fit"] as const satisfies readonly (keyof typeof icons)[];

const iconButtons: Group = {
	id: "icon-button",
	title: "アイコンボタン（iconButton）",
	columns: 4,
	examples: [
		{ label: "種類：既定", render: ({ log }) => iconButton(icons.refresh, "既定に戻す", () => log("click")) },
		{ label: "種類：settings-reset", render: ({ log }) => iconButton(icons.refresh, "既定に戻す", () => log("click"), { className: "settings-reset" }) },
		{ label: "状態：使えない（settings-reset）", render: ({ log }) => iconButton(icons.refresh, "既定に戻す", () => log("click"), { className: "settings-reset", attrs: { disabled: true } }) },
		{ label: "アイコンの例（既定）", render: ({ log }) => h("div.cv-row", null, ...ICON_SAMPLES.map((name) => iconButton(icons[name], name, () => log(`click: ${name}`)))) },
	],
};

// ── Banner ───────────────────────────────────────────

const BANNER_TEXT = "このファイルはディスク上で変更されました。";
const banner = (log: ExampleContext["log"], message: string, actions: string[]) =>
	h("div.banner", null, ...bannerParts(message, actions.map((label) => [label, () => log(`action: ${label}`)] as [string, () => void])));

const banners: Group = {
	id: "banner",
	title: "バナー（bannerParts）",
	columns: 4,
	examples: [
		{ label: "操作：なし", render: ({ log }) => banner(log, BANNER_TEXT, []) },
		{ label: "操作：1つ", render: ({ log }) => banner(log, BANNER_TEXT, ["読み込み直す"]) },
		{ label: "操作：2つ", render: ({ log }) => banner(log, BANNER_TEXT, ["読み込み直す", "このまま編集"]) },
		{ label: "文が長い（折り返す）", render: ({ log }) => banner(log, `${BANNER_TEXT}保存すると、ディスク上の変更を上書きします。読み込み直すと、この画面での変更は消えます。`, ["読み込み直す"]) },
	],
};

// ── Toast and context menu (portals) ─────────────────

const toasts: Group = {
	id: "toast",
	title: "トースト（toast）",
	columns: 2,
	examples: (["info", "error"] as const).map((kind) => ({
		label: `種類：${kind}`,
		render: () => trigger("トーストを出す", () => toast("ファイルを保存しました（サンプル）", kind)),
	})),
};

const menuTarget = (items: (MenuItem | "-")[]) => {
	const target = h("div.cv-target", { tabindex: "0" }, "ここを右クリック（Shift+F10）");
	target.addEventListener("contextmenu", (event) => contextMenu(event, items));
	return target;
};
const menuItem = (log: ExampleContext["log"], label: string, danger = false): MenuItem => ({ label, danger, run: () => log(`run: ${label}`) });

const menus: Group = {
	id: "context-menu",
	title: "右クリックメニュー（contextMenu）",
	columns: 3,
	examples: [
		{ label: "項目だけ", render: ({ log }) => menuTarget([menuItem(log, "開く"), menuItem(log, "パスをコピー"), menuItem(log, "名前を変更")]) },
		{ label: "区切りあり", render: ({ log }) => menuTarget([menuItem(log, "開く"), "-", menuItem(log, "パスをコピー"), menuItem(log, "名前を変更")]) },
		{ label: "危険な項目あり", render: ({ log }) => menuTarget([menuItem(log, "開く"), menuItem(log, "名前を変更"), "-", menuItem(log, "削除", true)]) },
	],
};

// ── Find bar ─────────────────────────────────────────

const FIND_TEXT = "verTerm はターミナルとプレビューを並べて使うアプリです。プレビューの中の文字は、この検索欄で探せます。検索の一致は、ページの文字を変えずに色を付けて示します。";
/** `query`: searched at once ("" leaves the bar open and empty). */
const findPane = (query: string) => {
	const text = h("p", null, FIND_TEXT);
	const pane = h("div.cv-frame.cv-pane", null, text);
	void createFindBar(pane, () => text).search(query);
	return pane;
};

const findBars: Group = {
	id: "find-bar",
	title: "検索欄（createFindBar）",
	columns: 3,
	// The highlight names are shared by every find bar (CSS.highlights): "no match" clears them,
	// so it is built before the bar that has matches.
	examples: [
		{ label: "状態：空", render: () => findPane("") },
		{ label: "状態：一致なし", render: () => findPane("存在しない語") },
		{ label: "状態：一致あり", render: () => findPane("プレビュー") },
	],
};

// ── Settings controls ────────────────────────────────

/** A settings window's state with nothing behind it: changes stay in this example. */
function editor(log: ExampleContext["log"], draw: (editor: SettingsEditor) => HTMLElement, edit?: (config: VertermConfig) => void, hooks: Record<HookAgent, boolean> | null = { claude: true, codex: false, opencode: false }) {
	const wrap = h("div.cv-frame.cv-settings");
	const config = structuredClone(verterm);
	edit?.(config);
	const state: SettingsEditor = {
		host: {
			boot: { config, defaults: verterm, configError: null, root: { id: "sample", path: "/sample", name: "sample", display: "~/sample", branch: "main" }, home: "/", platform: isMac ? "darwin" : "win32", defaultShell: "/bin/zsh", ptyBackend: "sample", smoke: false },
			isMac,
			actionTitles: ACTION_TITLES,
			apply: () => {},
			saved: () => {},
		},
		config,
		defaults: structuredClone(verterm),
		changed: () => log("changed（保存しない）"),
		draw: () => wrap.replaceChildren(draw(state)),
		hooksRegistered: hooks,
		recording: null,
	};
	state.draw();
	return wrap;
}

const FIELDS = PAGES.flatMap((page) => page.fields);
/** The first real field of each kind (the theme cards have their own group). Typed so a new kind is noticed. */
const FIELD_KINDS = {
	toggle: "切り替え",
	choice: "選択",
	color: "色",
	text: "文字",
	number: "数",
	list: "一覧",
	delay: "時間（0 で無効）",
	hooks: "登録ボタン",
} as const satisfies Record<Exclude<Field["kind"], "theme">, string>;
function fieldOf(kind: keyof typeof FIELD_KINDS): Field {
	const field = FIELDS.find((each) => each.kind === kind);
	if (!field) throw new Error(`settings has no "${kind}" field any more`);
	return field;
}
const fieldRow = (field: Field) => (state: SettingsEditor) => row(field.label, field.kind === "hooks" ? undefined : field.hint, fieldControls(state, field), rowLayout(field), field.kind === "hooks" ? undefined : field.title);

const settingsFields: Group = {
	id: "settings-field",
	title: "設定の行（fieldControls）",
	// The app's settings page is about this wide: narrower, the choice row overflows.
	columns: 2,
	examples: [
		...(Object.entries(FIELD_KINDS) as [keyof typeof FIELD_KINDS, string][])
			.filter(([kind]) => kind !== "hooks")
			.map(([kind, name]) => ({ label: `種類：${name}（${kind}）`, render: ({ log }: ExampleContext) => editor(log, fieldRow(fieldOf(kind))) })),
		{
			label: "状態：既定から変えた（toggle）",
			render: ({ log }) => {
				const field = fieldOf("toggle");
				return editor(log, fieldRow(field), (config) => {
					if (field.kind !== "hooks" && field.at.length === 2) (config[field.at[0]] as Record<string, unknown>)[field.at[1]] = !(verterm[field.at[0]] as Record<string, unknown>)[field.at[1]];
				});
			},
		},
	],
};

const HOOK_STATES: [string, Record<HookAgent, boolean> | null][] = [
	["確認中", null],
	["未登録", { claude: false, codex: false, opencode: false }],
	["登録済み", { claude: true, codex: true, opencode: true }],
];
const settingsHooks: Group = {
	id: "settings-hooks",
	title: "設定の登録ボタン（fieldControls の hooks）",
	columns: 3,
	examples: HOOK_STATES.map(([name, hooks]) => ({ label: `状態：${name}`, render: ({ log }) => editor(log, fieldRow(fieldOf("hooks")), undefined, hooks) })),
};

const KEY_ACTION: KeyAction = "splitRight";
const settingsKeys: Group = {
	id: "settings-key",
	title: "ショートカットの行（keyRow）",
	columns: 3,
	examples: [
		{ label: "状態：既定", render: ({ log }) => editor(log, (state) => keyRow(state, KEY_ACTION)) },
		{ label: "状態：既定から変えた", render: ({ log }) => editor(log, (state) => keyRow(state, KEY_ACTION), (config) => (config.keys[KEY_ACTION] = ["cmd+alt+right"])) },
		{ label: "状態：割り当てなし", render: ({ log }) => editor(log, (state) => keyRow(state, KEY_ACTION), (config) => (config.keys[KEY_ACTION] = [])) },
	],
};

const themes: Group = {
	id: "theme-cards",
	title: "テーマカード（themeCards）",
	columns: 1,
	examples: [{ label: "既定（verTerm を選択）", render: ({ log }) => editor(log, (state) => themeCards(state)) }],
};

// ── Usage panel ──────────────────────────────────────

/** `collapsed` and `compact` are the panel's own settings; the numbers come from the mock /api/usage. */
const usagePanel = (log: ExampleContext["log"], collapsed: boolean, compact: UsageCompactStyle) => {
	const el = h("section.usage", { hidden: true });
	const settings = { show: true, collapsed, compact };
	setupUsage(el, () => settings, () => log(`save: collapsed=${settings.collapsed}`));
	return h("div.cv-frame.cv-sidebar", null, el);
};
const usage: Group = {
	id: "usage",
	title: "使用量のパネル（setupUsage）",
	columns: 3,
	examples: [
		{ label: "状態：開いた", render: ({ log }) => usagePanel(log, false, "bar") },
		{ label: "状態：畳んだ（compact: bar）", render: ({ log }) => usagePanel(log, true, "bar") },
		{ label: "状態：畳んだ（compact: pie）", render: ({ log }) => usagePanel(log, true, "pie") },
	],
};

// ── Git panel ────────────────────────────────────────

const refused = (what: string) => () => Promise.reject(new Error(`キャンバスでは${what}を使いません`));
/** A workspace folder that only answers the git panel's and quick open's reads, from the fixtures. */
function sampleRoot(id: string): RootApi {
	return {
		id,
		tree: refused("ツリー"),
		stat: refused("stat"),
		fileUrl: () => "about:blank",
		fileBytes: refused("ファイル"),
		info: refused("フォルダーの情報"),
		ptySocket: () => {
			throw new Error("キャンバスではターミナルを開きません");
		},
		writeText: refused("書き込み"),
		writeNew: refused("書き込み"),
		files: async () => SAMPLE_FILES,
		search: refused("検索"),
		fs: refused("ファイル操作"),
		gitStatus: async () => GIT_CHANGES,
		gitDiff: async () => "",
		gitLog: async () => structuredClone(GIT_HISTORY),
		gitCommitFiles: async () => structuredClone(GIT_COMMIT_FILES),
		gitCommitDiff: async () => "",
		pullRequest: async () => null,
		gitWorktrees: async () => ({ info: null }),
		gitWorktreeList: async () => ({ list: null }),
		gitIssues: async () => ({ issues: null }),
		texTarget: refused("TeX"),
		buildTex: refused("TeX"),
	};
}

const gitPanel = (log: ExampleContext["log"], render: (panel: GitPanel, root: RootApi) => void) => {
	const panel = new GitPanel({
		openDiff: (path) => log(`openDiff: ${path}`),
		openCommitDiff: (_commit, shortHash, path) => log(`openCommitDiff: ${shortHash} ${path}`),
		openFile: (path) => log(`openFile: ${path}`),
	});
	render(panel, sampleRoot("sample"));
	return h("div.cv-frame.cv-panel", null, panel.el);
};
const git: Group = {
	id: "git-panel",
	title: "Git のパネル（GitPanel）",
	columns: 4,
	examples: [
		{ label: "状態：変更あり", render: ({ log }) => gitPanel(log, (panel, root) => panel.render(GIT_CHANGES, false, root)) },
		{ label: "状態：変更なし", render: ({ log }) => gitPanel(log, (panel, root) => panel.render(GIT_CLEAN, false, root)) },
		{ label: "状態：リポジトリの外", render: ({ log }) => gitPanel(log, (panel, root) => panel.render(GIT_NOT_REPO, false, root)) },
		{ label: "状態：読み込めない", render: ({ log }) => gitPanel(log, (panel, root) => panel.render(null, true, root)) },
	],
};

// ── Notifications and pickers (modal portals) ────────

interface Workspace {
	name: string;
}
const sampleView = (title: string): TabView => ({ kind: "terminal", title, icon: icons.terminal, el: h("div") });
function notifications(log: ExampleContext["log"], withNotices: boolean) {
	const center = new NotificationCenter<Workspace>({
		// Never "being looked at": every notice comes in unread (and asks for an OS notification, which the mock API drops).
		isVisible: () => false,
		reveal: (owner, view) => log(`reveal: ${owner.name} / ${view.title}`),
		ownerName: (owner) => owner.name,
		onChange: () => {},
	});
	if (withNotices) {
		const app = { name: "sample-app" };
		center.add(app, sampleView("claude"), "", "入力を待っています");
		center.add(app, sampleView("dev server"), "ビルド", "完了しました");
		center.add({ name: "docs" }, sampleView("codex"), "Codex", "作業が終わりました");
	}
	return trigger("通知の一覧を開く", () => center.togglePanel());
}
const notificationPanels: Group = {
	id: "notifications",
	title: "通知の一覧（NotificationCenter）",
	columns: 2,
	examples: [
		{ label: "内容：通知あり（未読3）", render: ({ log }) => notifications(log, true) },
		{ label: "内容：通知なし", render: ({ log }) => notifications(log, false) },
	],
};

const COMMANDS = (Object.entries(ACTION_TITLES) as [KeyAction, string][]).slice(0, 12).map(([id, title]) => ({ id, title }));
const pickers: Group = {
	id: "pickers",
	title: "ピッカー（commandPalette、quickOpen）",
	columns: 3,
	examples: [
		{
			label: "コマンドパレット",
			render: ({ log }) =>
				trigger("開く", () =>
					commandPalette(COMMANDS.map(({ id, title }) => ({ title, keywords: id, shortcut: verterm.keys[id][0] ? formatChord(verterm.keys[id][0], isMac) : undefined, run: () => log(`run: ${id}`) }))),
				),
		},
		{ label: "ファイル名で開く（リポジトリの中）", render: ({ log }) => trigger("開く", () => quickOpen(sampleRoot("sample"), (path) => log(`open: ${path}`))) },
		{ label: "ファイル名で開く（リポジトリの外）", render: ({ log }) => trigger("開く", () => quickOpen(sampleRoot("sample"), (path) => log(`open: ${path}`), true)) },
	],
};

export const GROUPS: Group[] = [
	iconButtons,
	banners,
	toasts,
	menus,
	findBars,
	notificationPanels,
	settingsFields,
	settingsHooks,
	settingsKeys,
	pickers,
	{ ...themes, wide: true },
	usage,
	{ ...git, wide: true },
];
