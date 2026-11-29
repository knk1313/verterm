// The controls of the settings window: one builder per kind of field, the
// theme cards and the shortcut recorder. Each takes the editor (the open
// window's state) and returns fresh elements; the window redraws on change.

import { isHexColor } from "../../shared/color";
import { type ClientBootstrap, type HookAgent, type VertermConfig, type KeyAction, sameJson } from "../../shared/config";
import { THEMES } from "../../shared/themes";
import { api } from "../api";
import { h, iconButton } from "../dom";
import { icons } from "../icons";
import { toast } from "../overlay";
import { chordFromEvent, formatChord, suspendShortcuts } from "../shortcuts";
import type { Field, FieldPath, HooksField, ValueField } from "./pages";

export interface SettingsHost {
	boot: ClientBootstrap;
	isMac: boolean;
	actionTitles: Record<KeyAction, string>;
	/** Apply the edited configuration to the running app. */
	apply(): void;
	/** The server has taken the change over (file listings may differ now). */
	saved(): void;
}

/** The state of the open settings window. */
export interface SettingsEditor {
	host: SettingsHost;
	/** The live configuration, edited in place. */
	config: VertermConfig;
	defaults: VertermConfig;
	/** The configuration was edited: apply it and save it shortly. */
	changed(): void;
	/** Rebuild the window from the configuration. */
	draw(): void;
	/** Whether each agent's settings already call the agent hook (null: not known yet). */
	hooksRegistered: Record<HookAgent, boolean> | null;
	/** Ends the shortcut recording in progress, if any. */
	recording: (() => void) | null;
}

export const read = (from: VertermConfig, at: FieldPath): unknown =>
	at.length === 1 ? from.workspace : (from[at[0]] as Record<string, unknown>)[at[1]];

export function write(editor: SettingsEditor, at: FieldPath, value: unknown) {
	const { config } = editor;
	if (at.length === 1) config.workspace = value as string | null;
	else (config[at[0]] as Record<string, unknown>)[at[1]] = value;
	// A colour changed by hand is no longer the preset.
	if (at[0] === "theme" && at[1] !== "preset" && !sameJson(config.theme, THEMES.find((theme) => theme.id === config.theme.preset)?.colors)) config.theme.preset = "custom";
	editor.changed();
}

/** The key that finds a control again after the window is redrawn (see index.ts). */
export const pathKey = (at: FieldPath) => at.join(".");

const resetButton = (label: string, focusKey: string, visible: boolean, run: () => void) =>
	iconButton(icons.refresh, "既定に戻す", run, {
		className: "settings-reset",
		attrs: { "aria-label": `${label}を既定に戻す`, "data-focus-key": `${focusKey}:reset`, ...(visible ? {} : { disabled: true }) },
	});

/** Where a reset button would be, on a row with nothing to reset: keeps the controls' right edges in line. */
const resetSlot = () => h("span.settings-reset-slot", { "aria-hidden": "true" });

export const row = (label: string, hint: string | undefined, controls: HTMLElement[], layout: "inline" | "stack" = "inline") =>
	h(
		`div.settings-row.${layout}`,
		null,
		h("div.settings-label", null, h("span", null, label), hint ? h("small", null, hint) : null),
		h("div.settings-control", null, ...controls),
	);

function toggleControl(field: ValueField, value: unknown, set: (next: unknown) => void): HTMLElement {
	const box = h("input.settings-switch", { type: "checkbox", role: "switch", "aria-label": field.label, "data-focus-key": pathKey(field.at) });
	box.checked = value === true;
	box.addEventListener("change", () => set(box.checked));
	return box;
}

/** Not a setting of verTerm's: a one-time registration in the agent's own settings. */
function hooksButton(editor: SettingsEditor, field: HooksField): HTMLElement {
	const registered = editor.hooksRegistered?.[field.agent] ?? null;
	const button = h("button.settings-action", { "aria-label": field.label, "data-focus-key": `hooks:${field.agent}`, ...(registered === false ? {} : { disabled: true }) }, registered === null ? "確認中…" : registered ? "登録済み" : "登録する");
	button.addEventListener("click", () => {
		api.enableAgentHooks(field.agent).then(
			(result) => {
				editor.hooksRegistered = result;
				toast(field.agent === "codex" ? "登録しました。次に開く Codex の /hooks で、verTerm のフックを許可してください" : "登録しました。次に開く Claude Code から反映されます");
				editor.draw();
			},
			(error) => toast(error instanceof Error ? error.message : String(error), "error"),
		);
	});
	return button;
}

/** A colour picker and the same colour as text. */
function colorControls(editor: SettingsEditor, field: ValueField, value: unknown, base: unknown, set: (next: unknown) => void): HTMLElement[] {
	const text = h("input.settings-input.code", { type: "text", spellcheck: "false", placeholder: field.placeholder ?? "#rrggbb", "aria-label": field.label, "data-focus-key": pathKey(field.at) });
	text.value = typeof value === "string" ? value : "";
	const swatch = h("input.settings-swatch", { type: "color", "aria-label": `${field.label}の色を選ぶ`, "data-focus-key": `${pathKey(field.at)}:swatch` });
	// An empty optional colour shows the text colour it falls back to.
	const fallback = String(editor.config.theme.text);
	swatch.value = isHexColor(text.value) ? text.value.toLowerCase() : isHexColor(fallback) ? fallback.toLowerCase() : "#808080";
	// Dragging in the colour picker previews live; the row is redrawn when it closes.
	swatch.addEventListener("input", () => {
		text.value = swatch.value;
		write(editor, field.at, swatch.value);
	});
	swatch.addEventListener("change", editor.draw);
	text.addEventListener("change", () => {
		const next = text.value.trim();
		if (isHexColor(next)) set(next);
		else if (!next && base === null) set(null);
		else {
			// Not a colour: back to the current value, and say why.
			toast(`「${field.label}」は #rrggbb の形で指定します`, "error");
			editor.draw();
		}
	});
	return [swatch, text];
}

/** One of a few values, as a row of buttons (a radio group). Arrow keys move between them. */
function choiceControl(field: ValueField, value: unknown, set: (next: unknown) => void): HTMLElement {
	const options = field.options ?? [];
	const group = h("div.settings-choice", { role: "radiogroup", "aria-label": field.label });
	const buttons = options.map((option, index) =>
		h(
			`button.settings-choice-option${option.value === value ? ".active" : ""}`,
			{
				role: "radio",
				"aria-checked": String(option.value === value),
				// Only the chosen one is in the tab order; the arrows move along the row.
				tabindex: option.value === value || (index === 0 && !options.some((each) => each.value === value)) ? "0" : "-1",
				"data-value": option.value,
				"data-focus-key": `${pathKey(field.at)}:${option.value}`,
				onClick: () => {
					if (option.value !== value) set(option.value);
				},
			},
			option.label,
		),
	);
	group.addEventListener("keydown", (event) => {
		const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
		if (step === 0) return;
		event.preventDefault();
		const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
		const next = buttons[(Math.max(0, at) + step + buttons.length) % buttons.length];
		// Focus first: the redraw that follows the choice puts the keyboard back on the focused option.
		next?.focus();
		next?.click();
	});
	group.append(...buttons);
	return group;
}

/** A list with one entry per line (entries that may contain commas). The box grows with its lines. */
function linesControl(field: ValueField, value: unknown, set: (next: unknown) => void): HTMLElement {
	const box = h("textarea.settings-input.settings-lines", { spellcheck: "false", "aria-label": field.label, "data-focus-key": pathKey(field.at) });
	box.value = (value as string[]).join("\n");
	// One empty line below the last entry to type the next one; a scroll bar past 12.
	const fit = () => {
		box.rows = Math.min(12, Math.max(3, box.value.split("\n").length + 1));
	};
	fit();
	box.addEventListener("input", fit);
	box.addEventListener("change", () => set(box.value.split("\n").map((line) => line.trim()).filter(Boolean)));
	return box;
}

/** A text box for text, numbers, a delay (0 = off) and comma-separated lists. */
function inputControl(editor: SettingsEditor, field: ValueField, value: unknown, base: unknown, set: (next: unknown) => void): HTMLElement {
	const input = h("input.settings-input", {
		type: field.kind === "number" || field.kind === "delay" ? "number" : "text",
		spellcheck: "false",
		placeholder: field.placeholder,
		min: field.min,
		max: field.max,
		"aria-label": field.label,
		"data-focus-key": pathKey(field.at),
	});
	if (field.kind === "list") input.value = (value as string[]).join(", ");
	else if (field.kind === "delay") input.value = String(value === false ? 0 : value);
	else input.value = value === null ? "" : String(value);
	input.addEventListener("change", () => {
		const raw = input.value.trim();
		if (field.kind === "list") {
			const items = raw.split(",").map((item) => item.trim()).filter(Boolean);
			// Too many: keep the first ones, and say so (the box shows them after the redraw).
			if (field.maxItems !== undefined && items.length > field.maxItems) toast(`「${field.label}」は ${field.maxItems} つまでです。先頭の ${field.maxItems} つにしました`);
			return set(items.slice(0, field.maxItems));
		}
		if (field.kind === "number" || field.kind === "delay") {
			const number = Math.round(Number(raw));
			const range = field.min !== undefined && field.max !== undefined ? `${field.min}〜${field.max} の数` : "数";
			if (!Number.isFinite(number) || raw === "") {
				toast(`「${field.label}」は ${range}で指定します`, "error");
				return editor.draw();
			}
			const clamped = Math.min(field.max ?? number, Math.max(field.min ?? number, number));
			// Out of range: use the nearest end, and say so (the box shows it after the redraw).
			if (clamped !== number) toast(`「${field.label}」は ${range}で指定します。${clamped} にしました`);
			return set(field.kind === "delay" && clamped === 0 ? false : clamped);
		}
		if (!raw && base !== null) {
			toast(`「${field.label}」は空にできません`, "error");
			return editor.draw();
		}
		if (!raw) return set(null);
		set(raw);
	});
	return input;
}

/** The controls at the right of a field's row (every kind except the theme cards). */
export function fieldControls(editor: SettingsEditor, field: Field): HTMLElement[] {
	// Nothing to reset here, but the empty slot keeps this button's right edge in line with the other rows.
	if (field.kind === "hooks") return [hooksButton(editor, field), resetSlot()];
	const value = read(editor.config, field.at);
	const base = read(editor.defaults, field.at);
	const set = (next: unknown) => {
		write(editor, field.at, next);
		editor.draw();
	};
	const reset = resetButton(field.label, pathKey(field.at), !sameJson(value, base), () => set(structuredClone(base)));
	if (field.kind === "toggle") return [toggleControl(field, value, set), reset];
	if (field.kind === "color") return [...colorControls(editor, field, value, base, set), reset];
	if (field.kind === "choice") return [choiceControl(field, value, set), reset];
	if (field.kind === "lines") return [linesControl(field, value, set), reset];
	return [inputControl(editor, field, value, base, set), reset];
}

/** The themes as cards, each a small picture of the app in its colours. */
export function themeCards(editor: SettingsEditor): HTMLElement {
	const { config } = editor;
	const choose = (id: string) => {
		const theme = THEMES.find((each) => each.id === id);
		if (!theme) return;
		Object.assign(config.theme, structuredClone(theme.colors));
		config.terminal.foreground = null;
		editor.changed();
		editor.draw();
	};
	return h(
		"div.theme-grid",
		{ role: "radiogroup", "aria-label": "テーマ" },
		...THEMES.map(({ id, name, colors }) =>
			h(
				`button.theme-card${config.theme.preset === id ? ".active" : ""}`,
				{ role: "radio", "aria-checked": String(config.theme.preset === id), "aria-label": name, "data-theme": id, "data-focus-key": `theme:${id}`, onClick: () => choose(id) },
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
}

/** One action's shortcut: click the key, then press the new combination. */
export function keyRow(editor: SettingsEditor, action: KeyAction): HTMLElement {
	const { host, config, defaults } = editor;
	const chords = config.keys[action] ?? [];
	const set = (next: string[]) => {
		config.keys[action] = next;
		editor.changed();
		editor.draw();
	};
	const shown = chords[0] ? formatChord(chords[0], host.isMac) : "なし";
	const button = h(
		"button.settings-key",
		{ title: "クリックして、新しいキーを押す", "aria-label": `${host.actionTitles[action]}のショートカット: ${shown}`, "data-focus-key": `key:${action}` },
		shown,
	);
	button.addEventListener("click", () => {
		// Another key is being recorded: this click only ends that (ending it redraws the list).
		if (editor.recording) return editor.recording();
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
			editor.recording = null;
			editor.draw();
		};
		editor.recording = stop;
		window.addEventListener("keydown", onKey, true);
	});
	return row(host.actionTitles[action], undefined, [
		button,
		resetButton(host.actionTitles[action], `key:${action}`, !sameJson(chords, defaults.keys[action]), () => set([...defaults.keys[action]])),
	]);
}
