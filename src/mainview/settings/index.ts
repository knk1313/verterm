// The settings window (Cmd+,). Every change is applied at once and written to
// ~/.verterm/config.json as a difference from the built-in defaults.

import { type KeyAction, sameJson } from "../../shared/config";
import { api } from "../api";
import { icons } from "../icons";
import { h, textButton } from "../dom";
import { closeOverlays, focusOwner, giveBack, keepFocusIn, overlayClosed, overlayOpened, toast } from "../overlay";
import { fieldControls, keyRow, read, row, type SettingsEditor, type SettingsHost, themeCards, write } from "./controls";
import { KEYS_PAGE, KEYS_TITLE, type Page, PAGES, rowLayout } from "./pages";

export type { SettingsHost };

/** A page's title and its "reset everything" button. */
const pageHead = (title: string, dirty: boolean, reset: () => void) =>
	h("header.settings-head", null, h("h2", null, title), textButton("すべて既定に戻す", reset, { attrs: { "data-focus-key": "page:reset", disabled: !dirty } }));

function fieldsPage(editor: SettingsEditor, page: Page): HTMLElement[] {
	const { config, defaults } = editor;
	const values = page.fields.filter((field) => field.kind !== "hooks");
	const dirty = values.some((field) => !sameJson(read(config, field.at), read(defaults, field.at))) || (page.id === "appearance" && !sameJson(config.theme, defaults.theme));
	return [
		pageHead(page.title, dirty, () => {
			// The theme goes back as a whole (its 16 terminal colours have no field of their own).
			if (page.id === "appearance") Object.assign(config.theme, structuredClone(defaults.theme));
			for (const field of values) write(editor, field.at, structuredClone(read(defaults, field.at)));
			editor.draw();
		}),
		...page.fields.map((field) => (field.kind === "theme" ? themeCards(editor) : row(field.label, field.kind === "hooks" ? undefined : field.hint, fieldControls(editor, field), rowLayout(field), field.kind === "hooks" ? undefined : field.title))),
	];
}

function keysPage(editor: SettingsEditor): HTMLElement[] {
	const { host, config, defaults } = editor;
	const actions = Object.keys(host.actionTitles) as KeyAction[];
	const dirty = actions.some((action) => !sameJson(config.keys[action], defaults.keys[action]));
	return [
		pageHead(KEYS_TITLE, dirty, () => {
			for (const action of actions) config.keys[action] = [...defaults.keys[action]];
			editor.changed();
			editor.draw();
		}),
		...actions.map((action) => keyRow(editor, action)),
	];
}

/** The icon before each page's name in the list at the left. */
const PAGE_ICONS: Record<string, string> = {
	appearance: icons.palette,
	terminal: icons.terminal,
	files: icons.files,
	browser: icons.globe,
	general: icons.sliders,
	agents: icons.bot,
	[KEYS_PAGE]: icons.keyboard,
};

let close: (() => void) | null = null;

/** Open the settings (or close them if they are open). */
export function toggleSettings(host: SettingsHost, page = "appearance") {
	if (close) {
		close();
		return;
	}

	closeOverlays();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const save = () => {
		clearTimeout(timer);
		timer = undefined;
		api.saveConfig(editor.config).then(
			() => host.saved(),
			(error) => toast(`設定を保存できませんでした: ${error instanceof Error ? error.message : String(error)}`, "error"),
		);
	};

	const nav = h("nav.settings-nav");
	const body = h("div.settings-body");
	// Where the keyboard was, to give it back on close.
	const opener = focusOwner();
	const panel = h("div.settings", { role: "dialog", "aria-modal": "true", "aria-label": "設定" }, nav, body);
	const backdrop = h("div.settings-backdrop", null, panel);

	const draw = () => {
		const inNav = nav.contains(document.activeElement);
		nav.replaceChildren(
			h("div.settings-title", null, "設定"),
			...[...PAGES.map((item) => [item.id, item.title] as const), [KEYS_PAGE, KEYS_TITLE] as const].map(([id, title]) =>
				h(`button.settings-tab${id === page ? ".active" : ""}`, { "data-page": id, "aria-current": id === page ? "page" : undefined, onClick: () => show(id) }, h("span.settings-tab-icon", { html: PAGE_ICONS[id] ?? "" }), h("span.settings-tab-label", null, title)),
			),
		);
		if (inNav) nav.querySelector<HTMLElement>(".settings-tab.active")?.focus();
		const current = PAGES.find((item) => item.id === page);
		const top = body.scrollTop;
		// Redrawing replaces the controls: remember which one had the keyboard.
		const focused = body.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.focusKey : undefined;
		body.replaceChildren(...(current ? fieldsPage(editor, current) : keysPage(editor)));
		body.scrollTop = top;
		if (focused === undefined) return;
		const again = [...body.querySelectorAll<HTMLElement>("[data-focus-key]")].find((el) => el.dataset.focusKey === focused);
		// A reset button is disabled once it has done its job: fall back to its row, then to the page's tab.
		const usable = (el: HTMLElement | null | undefined) => (el && !(el as HTMLButtonElement).disabled ? el : null);
		const row = again?.closest(".settings-control")?.querySelector<HTMLElement>("input:not(:disabled), button:not(:disabled)");
		(usable(again) ?? usable(row) ?? nav.querySelector<HTMLElement>(".settings-tab.active"))?.focus();
	};
	const show = (next: string) => {
		editor.recording?.();
		page = next;
		draw();
		body.scrollTop = 0;
	};

	const editor: SettingsEditor = {
		host,
		config: host.boot.config,
		defaults: host.boot.defaults,
		changed: () => {
			host.apply();
			clearTimeout(timer);
			timer = setTimeout(save, 300);
		},
		draw,
		hooksRegistered: null,
		recording: null,
	};
	api.agentHooks().then(
		(result) => {
			editor.hooksRegistered = result;
			if (close) draw();
		},
		() => {},
	);

	const onKey = (event: KeyboardEvent) => {
		if (editor.recording) return; // the shortcut recorder takes every key
		if (event.key === "Tab") return keepFocusIn(panel, event);
		if (event.key !== "Escape") return;
		event.stopPropagation();
		close?.();
	};
	const closing = (close = () => {
		editor.recording?.();
		if (timer !== undefined) save();
		window.removeEventListener("keydown", onKey, true);
		backdrop.remove();
		overlayClosed(closing);
		close = null;
		giveBack(opener);
	});
	backdrop.addEventListener("mousedown", (down) => {
		if (down.target === backdrop) close?.();
	});
	window.addEventListener("keydown", onKey, true);
	document.body.append(backdrop);
	overlayOpened(closing);
	draw();
	nav.querySelector<HTMLElement>(".settings-tab.active")?.focus();
}
