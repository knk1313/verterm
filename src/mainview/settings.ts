// The settings window (Cmd+,). Every change is applied at once and written to
// ~/.green/config.json as a difference from the built-in defaults.

import type { ClientBootstrap, GreenConfig, KeyAction } from "../shared/config";
import { api } from "./api";
import { h } from "./dom";
import { icons } from "./icons";
import { overlayClosed, overlayOpened, toast } from "./overlay";
import { THEMES } from "../shared/themes";
import { chordFromEvent, formatChord, suspendShortcuts } from "./shortcuts";

export interface SettingsHost {
	boot: ClientBootstrap;
	isMac: boolean;
	actionTitles: Record<KeyAction, string>;
	/** Apply the edited configuration to the running app. */
	apply(): void;
	/** The server has taken the change over (file listings may differ now). */
	saved(): void;
}

type Section = Exclude<keyof GreenConfig, "workspace" | "keys">;

interface Field {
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

interface Page {
	id: string;
	title: string;
	note?: string;
	fields: Field[];
}

const PAGES: Page[] = [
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

const KEYS_PAGE = "keys";
const isHex = (value: string) => /^#[0-9a-f]{6}$/i.test(value);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

let close: (() => void) | null = null;

/** Open the settings (or close them if they are open). */
export function toggleSettings(host: SettingsHost, page = "appearance") {
	if (close) {
		close();
		return;
	}
	const { config, defaults } = host.boot;
	const read = (from: GreenConfig, at: Field["at"]): unknown =>
		at.length === 1 ? from.workspace : (from[at[0]] as Record<string, unknown>)[at[1]];
	const write = (at: Field["at"], value: unknown) => {
		if (at.length === 1) config.workspace = value as string | null;
		else (config[at[0]] as Record<string, unknown>)[at[1]] = value;
		// A colour changed by hand is no longer the preset.
		if (at[0] === "theme" && at[1] !== "preset" && !same(config.theme, THEMES.find((theme) => theme.id === config.theme.preset)?.colors)) config.theme.preset = "custom";
		changed();
	};

	let timer: ReturnType<typeof setTimeout> | undefined;
	const save = () => {
		clearTimeout(timer);
		timer = undefined;
		api.saveConfig(config).then(
			() => host.saved(),
			(error) => toast(`設定を保存できませんでした: ${error instanceof Error ? error.message : String(error)}`, "error"),
		);
	};
	const changed = () => {
		host.apply();
		clearTimeout(timer);
		timer = setTimeout(save, 300);
	};

	const nav = h("nav.settings-nav");
	const body = h("div.settings-body");
	const panel = h("div.settings", { role: "dialog", "aria-label": "設定" }, nav, body);
	const backdrop = h("div.settings-backdrop", null, panel);
	let recording: (() => void) | null = null;
	let hooksRegistered: boolean | null = null;
	api.agentHooks().then(
		(result) => {
			hooksRegistered = result.claude;
			if (close) draw();
		},
		() => {},
	);

	const resetButton = (visible: boolean, run: () => void) =>
		h("button.icon-btn.settings-reset", { title: "既定に戻す", html: icons.refresh, onClick: run, ...(visible ? {} : { disabled: true }) });

	const control = (field: Field): HTMLElement[] => {
		const value = read(config, field.at);
		const base = read(defaults, field.at);
		const set = (next: unknown) => {
			write(field.at, next);
			draw();
		};
		const reset = resetButton(!same(value, base), () => set(structuredClone(base)));
		if (field.kind === "toggle") {
			const box = h("input.settings-switch", { type: "checkbox", role: "switch", "aria-label": field.label });
			box.checked = value === true;
			box.addEventListener("change", () => set(box.checked));
			return [box, reset];
		}
		if (field.kind === "hooks") {
			// Not a setting of Green's: a one-time registration in the agent's own settings.
			const button = h("button.settings-action", { "aria-label": field.label, ...(hooksRegistered === false ? {} : { disabled: true }) }, hooksRegistered === null ? "確認中…" : hooksRegistered ? "登録済み" : "登録する");
			button.addEventListener("click", () => {
				api.enableAgentHooks().then(
					(result) => {
						hooksRegistered = result.claude;
						toast("登録しました。次に開く Claude Code から反映されます");
						draw();
					},
					(error) => toast(error instanceof Error ? error.message : String(error), "error"),
				);
			});
			return [button];
		}
		if (field.kind === "color") {
			const text = h("input.settings-input.code", { type: "text", spellcheck: "false", placeholder: field.placeholder ?? "#rrggbb", "aria-label": field.label });
			text.value = typeof value === "string" ? value : "";
			const swatch = h("input.settings-swatch", { type: "color", "aria-label": `${field.label}の色を選ぶ` });
			swatch.value = isHex(text.value) ? text.value.toLowerCase() : isHex(String(read(config, ["theme", "text"]))) ? String(read(config, ["theme", "text"])).toLowerCase() : "#808080";
			// Dragging in the colour picker previews live; the row is redrawn when it closes.
			swatch.addEventListener("input", () => {
				text.value = swatch.value;
				write(field.at, swatch.value);
			});
			swatch.addEventListener("change", draw);
			text.addEventListener("change", () => {
				const next = text.value.trim();
				if (isHex(next)) set(next);
				else if (!next && base === null) set(null);
				else draw(); // not a colour: back to the current value
			});
			return [swatch, text, reset];
		}
		const input = h("input.settings-input", {
			type: field.kind === "number" || field.kind === "delay" ? "number" : "text",
			spellcheck: "false",
			placeholder: field.placeholder,
			min: field.min,
			max: field.max,
			"aria-label": field.label,
		});
		if (field.kind === "list") input.value = (value as string[]).join(", ");
		else if (field.kind === "delay") input.value = String(value === false ? 0 : value);
		else input.value = value === null ? "" : String(value);
		if (field.kind === "text" && field.at[1] === "fontFamily") input.classList.add("wide");
		if (field.kind === "list") input.classList.add("wide");
		input.addEventListener("change", () => {
			const raw = input.value.trim();
			if (field.kind === "list") return set(raw.split(",").map((item) => item.trim()).filter(Boolean));
			if (field.kind === "number" || field.kind === "delay") {
				const number = Math.round(Number(raw));
				if (!Number.isFinite(number) || raw === "") return draw();
				const clamped = Math.min(field.max ?? number, Math.max(field.min ?? number, number));
				return set(field.kind === "delay" && clamped === 0 ? false : clamped);
			}
			if (!raw) return base === null ? set(null) : draw();
			set(raw);
		});
		return [input, reset];
	};

	/** The themes as cards, each a small picture of the app in its colours. */
	const themeCards = (): HTMLElement => {
		const choose = (id: string) => {
			const theme = THEMES.find((each) => each.id === id);
			if (!theme) return;
			Object.assign(config.theme, structuredClone(theme.colors));
			config.terminal.foreground = null;
			changed();
			draw();
		};
		return h(
			"div.theme-grid",
			{ role: "radiogroup", "aria-label": "テーマ" },
			...THEMES.map(({ id, name, colors }) =>
				h(
					`button.theme-card${config.theme.preset === id ? ".active" : ""}`,
					{ role: "radio", "aria-checked": String(config.theme.preset === id), "aria-label": name, "data-theme": id, onClick: () => choose(id) },
					h(
						"span.theme-preview",
						{ style: `background: ${colors.background}; border-color: ${colors.border}` },
						h("span.theme-side", { style: `background: ${colors.surface}` }, h("span.theme-chip", { style: `background: ${colors.accent}` })),
						h(
							"span.theme-lines",
							null,
							h("span", { style: `background: ${colors.text}; width: 62%` }),
							h("span", { style: `background: ${colors.textMuted}; width: 40%` }),
							h("span.theme-ansi", null, ...[1, 2, 3, 4, 5, 6].map((index) => h("i", { style: `background: ${colors.ansi[index]}` }))),
						),
					),
					h("span.theme-name", null, name),
				),
			),
		);
	};

	const row = (label: string, hint: string | undefined, controls: HTMLElement[]) =>
		h(
			"div.settings-row",
			null,
			h("div.settings-label", null, h("span", null, label), hint ? h("small", null, hint) : null),
			h("div.settings-control", null, ...controls),
		);

	const keyRow = (action: KeyAction) => {
		const chords = config.keys[action] ?? [];
		const set = (next: string[]) => {
			config.keys[action] = next;
			changed();
			draw();
		};
		const button = h("button.settings-key", { title: "クリックして、新しいキーを押す" }, chords[0] ? formatChord(chords[0], host.isMac) : "なし");
		button.addEventListener("click", () => {
			// Another key is being recorded: this click only ends that (ending it redraws the list).
			if (recording) return recording();
			button.textContent = "キーを押す…";
			button.classList.add("recording");
			suspendShortcuts(true);
			const onKey = (event: KeyboardEvent) => {
				event.preventDefault();
				event.stopPropagation();
				if (event.key === "Escape") return stop();
				if (event.key === "Backspace" || event.key === "Delete") {
					stop();
					return set([]);
				}
				const chord = chordFromEvent(event, host.isMac);
				if (!chord) return; // a modifier on its own: keep waiting
				stop();
				const taken = (Object.keys(config.keys) as KeyAction[]).find((other) => other !== action && config.keys[other].includes(chord));
				if (taken) {
					toast(`${formatChord(chord, host.isMac)} は「${host.actionTitles[taken]}」で使っています`, "error");
					return;
				}
				set([chord]);
			};
			const stop = () => {
				window.removeEventListener("keydown", onKey, true);
				suspendShortcuts(false);
				recording = null;
				draw();
			};
			recording = stop;
			window.addEventListener("keydown", onKey, true);
		});
		return row(host.actionTitles[action], undefined, [
			button,
			resetButton(!same(chords, defaults.keys[action]), () => set([...defaults.keys[action]])),
		]);
	};

	const draw = () => {
		nav.replaceChildren(
			h("div.settings-title", null, "設定"),
			...[...PAGES.map((item) => [item.id, item.title] as const), [KEYS_PAGE, "キーボードショートカット"] as const].map(([id, title]) =>
				h(`button.settings-tab${id === page ? ".active" : ""}`, { "data-page": id, onClick: () => show(id) }, title),
			),
		);
		const current = PAGES.find((item) => item.id === page);
		const top = body.scrollTop;
		// Redrawing replaces the controls: remember which one had the keyboard.
		const focused = body.contains(document.activeElement) ? document.activeElement?.getAttribute("aria-label") : null;
		if (current) {
			const dirty = current.fields.some((field) => !same(read(config, field.at), read(defaults, field.at))) || (current.id === "appearance" && !same(config.theme, defaults.theme));
			body.replaceChildren(
				h(
					"header.settings-head",
					null,
					h("h2", null, current.title),
					h(
						"button.text-btn",
						{
							...(dirty ? {} : { disabled: true }),
							onClick: () => {
								// The theme goes back as a whole (its 16 terminal colours have no field of their own).
								if (current.id === "appearance") Object.assign(config.theme, structuredClone(defaults.theme));
								for (const field of current.fields) write(field.at, structuredClone(read(defaults, field.at)));
								draw();
							},
						},
						"すべて既定に戻す",
					),
				),
				...(current.note ? [h("p.settings-note", null, current.note)] : []),
				...current.fields.map((field) => (field.kind === "theme" ? themeCards() : row(field.label, field.hint, control(field)))),
			);
		} else {
			const actions = Object.keys(host.actionTitles) as KeyAction[];
			const dirty = actions.some((action) => !same(config.keys[action], defaults.keys[action]));
			body.replaceChildren(
				h(
					"header.settings-head",
					null,
					h("h2", null, "キーボードショートカット"),
					h(
						"button.text-btn",
						{
							...(dirty ? {} : { disabled: true }),
							onClick: () => {
								for (const action of actions) config.keys[action] = [...defaults.keys[action]];
								changed();
								draw();
							},
						},
						"すべて既定に戻す",
					),
				),
				h("p.settings-note", null, "キーをクリックして、新しい組み合わせを押します。Esc で取り消し、Delete で割り当てなしにします。"),
				...actions.map(keyRow),
			);
		}
		body.scrollTop = top;
		if (focused) [...body.querySelectorAll<HTMLElement>("[aria-label]")].find((el) => el.getAttribute("aria-label") === focused)?.focus();
	};
	const show = (next: string) => {
		recording?.();
		page = next;
		draw();
		body.scrollTop = 0;
	};

	const onKey = (event: KeyboardEvent) => {
		if (event.key !== "Escape" || recording) return;
		event.stopPropagation();
		close?.();
	};
	close = () => {
		recording?.();
		if (timer !== undefined) save();
		window.removeEventListener("keydown", onKey, true);
		backdrop.remove();
		overlayClosed();
		close = null;
	};
	backdrop.addEventListener("mousedown", (down) => {
		if (down.target === backdrop) close?.();
	});
	window.addEventListener("keydown", onKey, true);
	document.body.append(backdrop);
	overlayOpened();
	draw();
	nav.querySelector<HTMLElement>(".settings-tab.active")?.focus();
}
