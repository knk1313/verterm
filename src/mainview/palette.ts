// The floating picker behind quick open (Cmd+P) and the command palette
// (Cmd+Shift+P): type to filter, arrows to move, Enter to choose.

import type { RootApi } from "./api";
import { h } from "./dom";
import { iconFor } from "./icons";
import { composing } from "./ime";
import { closeOverlays, focusOwner, giveBack, overlayClosed, overlayOpened, toast } from "./overlay";
import { baseName, dirName } from "./paths";

const LIMIT = 60;

/** Score `text` against a lower-cased query; null if it does not match. Higher is better. */
function score(text: string, query: string): number | null {
	const lower = text.toLowerCase();
	const nameStart = lower.lastIndexOf("/") + 1;
	const inName = lower.indexOf(query, nameStart);
	if (inName >= 0) {
		// Substring of the file name: best, and better the earlier / tighter it is.
		return 1000 - (inName - nameStart) * 2 - (lower.length - nameStart - query.length) - lower.length * 0.01;
	}
	const inPath = lower.indexOf(query);
	if (inPath >= 0) return 600 - inPath - lower.length * 0.01;

	// Otherwise the characters must appear in order; reward runs and word starts.
	let total = 0;
	let at = -1;
	let run = 0;
	for (const ch of query) {
		const next = lower.indexOf(ch, at + 1);
		if (next < 0) return null;
		run = next === at + 1 ? run + 1 : 0;
		const boundary = next === 0 || "/._- ".includes(lower[next - 1]!);
		total += 1 + run * 3 + (boundary ? 6 : 0) + (next >= nameStart ? 2 : 0);
		at = next;
	}
	return total - lower.length * 0.05;
}

function rank<T>(items: T[], text: (item: T) => string, query: string, limit: number): T[] {
	// NFC on both sides: a file made in Finder has "ガ" as two characters ("カ" and the mark) on disk,
	// where an IME types one. (git lists them as one; the walk outside a repository, as on disk.)
	const needle = query.trim().normalize("NFC").toLowerCase().replace(/\s+/g, "");
	if (!needle) return items.slice(0, limit);
	const scored: [number, T][] = [];
	for (const item of items) {
		const value = score(text(item).normalize("NFC"), needle);
		if (value !== null) scored.push([value, item]);
	}
	return scored
		.sort((a, b) => b[0] - a[0] || text(a[1]).localeCompare(text(b[1])))
		.slice(0, limit)
		.map(([, item]) => item);
}

/** Best matches for `query`, best first. An empty query returns the first files. */
export function rankFiles(files: string[], query: string, limit = LIMIT): string[] {
	return rank(files, (file) => file, query, limit);
}

export interface PickerItem {
	/** Main text. */
	label: string;
	/** Dimmed text after the label (folder, description). */
	detail?: string;
	/** Right-aligned hint (keyboard shortcut). */
	hint?: string;
	icon?: string;
	/** What the query is matched against (defaults to the label). */
	search?: string;
	run(): void;
}

let closeOpenPicker: (() => void) | null = null;
/** Which picker that is. */
let openPlaceholder = "";

/** Show a picker. Calling it again while one is open just closes that one (toggle). */
function openPicker(placeholder: string, load: () => Promise<PickerItem[]>, emptyText: string) {
	if (closeOpenPicker) {
		closeOpenPicker();
		if (openPlaceholder === placeholder) return;
	}
	closeOverlays();
	openPlaceholder = placeholder;
	// Where the keyboard was, to give it back on close.
	const opener = focusOwner();
	// A combobox: the keyboard stays in the box, and aria-activedescendant tells
	// screen readers which row of the listbox the arrows have reached.
	const input = h("input.palette-input", {
		type: "text",
		placeholder,
		spellcheck: "false",
		role: "combobox",
		"aria-expanded": "true",
		"aria-controls": "palette-list",
		"aria-autocomplete": "list",
		"aria-label": placeholder,
	});
	const list = h("div.palette-list", { id: "palette-list", role: "listbox", "aria-label": placeholder });
	const backdrop = h("div.palette-backdrop", null, h("div.palette", null, input, list));
	let all: PickerItem[] | null = null;
	let shown: PickerItem[] = [];
	let selected = 0;
	/** Enter was pressed before the list was read: choose once it is. */
	let chosen = false;

	const close = () => {
		backdrop.remove();
		closeOpenPicker = null;
		overlayClosed(close);
		// The chosen item runs after this and may move the keyboard elsewhere.
		giveBack(opener);
	};
	const pick = (item: PickerItem | undefined) => {
		close();
		item?.run();
	};
	/** Move the highlight without ranking again (the arrow keys). */
	const select = (index: number) => {
		const rows = list.querySelectorAll<HTMLElement>(".palette-row");
		rows[selected]?.classList.remove("selected");
		rows[selected]?.setAttribute("aria-selected", "false");
		selected = index;
		const row = rows[selected];
		if (!row) {
			input.removeAttribute("aria-activedescendant");
			return;
		}
		row.classList.add("selected");
		row.setAttribute("aria-selected", "true");
		input.setAttribute("aria-activedescendant", row.id);
		row.scrollIntoView({ block: "nearest" });
	};
	/** Rank the items for the query and rebuild the list (typing, loading). */
	const render = () => {
		shown = rank(all ?? [], (item) => item.search ?? item.label, input.value, LIMIT);
		list.replaceChildren(
			...(shown.length
				? shown.map((item, index) => {
						const row = h(
							"div.palette-row",
							{ role: "option", id: `palette-option-${index}`, "aria-selected": "false" },
							item.icon ? h("span.tree-icon", { html: item.icon }) : null,
							h("span.palette-name", null, item.label),
							h("span.palette-dir", null, item.detail ?? ""),
							item.hint ? h("span.palette-hint", null, item.hint) : null,
						);
						row.addEventListener("click", () => pick(item));
						return row;
					})
				: [h("div.palette-empty", null, all === null ? "読み込み中…" : emptyText)]),
		);
		select(Math.min(selected, Math.max(0, shown.length - 1)));
	};

	input.addEventListener("input", () => {
		selected = 0;
		chosen = false;
		render();
	});
	input.addEventListener("keydown", (event) => {
		if (composing(event)) return; // the Enter that confirms an IME conversion is not "choose"
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			select((selected + (event.key === "ArrowDown" ? 1 : -1) + shown.length) % Math.max(1, shown.length));
		} else if (event.key === "Enter") {
			event.preventDefault();
			if (all === null) chosen = true;
			else pick(shown[selected]);
		} else if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			close();
		}
	});
	backdrop.addEventListener("mousedown", (event) => {
		if (event.target === backdrop) close();
	});

	document.body.append(backdrop);
	overlayOpened(close);
	closeOpenPicker = close;
	render();
	input.focus();
	load()
		.then((items) => {
			all = items;
			if (closeOpenPicker !== close) return;
			render();
			if (chosen && shown[0]) pick(shown[0]);
		})
		.catch((error) => {
			// Only if it is still this picker that is open: closing twice would count one overlay too few.
			if (closeOpenPicker === close) close();
			toast(error instanceof Error ? error.message : String(error), "error");
		});
}

/** Quick open: fuzzy-find a file of the workspace by name. */
export function quickOpen(files: RootApi, onPick: (path: string) => void, outsideRepo = false) {
	openPicker(
		"ファイル名で検索",
		async () =>
			(await files.files()).map((path) => ({
				label: baseName(path),
				detail: dirName(path),
				icon: iconFor(path),
				search: path,
				run: () => onPick(path),
			})),
		// Outside a repository the listing stops at nearby files (see files.ts), so "none" may be wrong.
		outsideRepo ? "近くのファイルには見つかりません" : "見つかりません",
	);
}

export interface Command {
	title: string;
	/** Shortcut as shown to the user, if any. */
	shortcut?: string;
	/** Extra words to match (the action's id). */
	keywords?: string;
	run(): void;
}

/** Command palette: every action by name, with its shortcut. */
export function commandPalette(commands: Command[]) {
	openPicker(
		"コマンドを検索",
		async () =>
			commands.map((command) => ({
				label: command.title,
				hint: command.shortcut,
				search: `${command.title} ${command.keywords ?? ""}`,
				run: command.run,
			})),
		"見つかりません",
	);
}

/** Jump anywhere: every group and tab of every workspace (the items: jump.ts). */
export function jumpPalette(items: PickerItem[]) {
	openPicker("移動先を検索", async () => items, "見つかりません");
}
