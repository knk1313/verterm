// Quick open (Cmd+P): fuzzy-find a file of the current workspace by name.

import type { RootApi } from "./api";
import { h } from "./dom";
import { iconFor } from "./icons";
import { overlayClosed, overlayOpened, toast } from "./overlay";
import { baseName, dirName } from "./paths";

const LIMIT = 60;

/** Score `path` against a lower-cased query; null if it does not match. Higher is better. */
function score(path: string, query: string): number | null {
	const lower = path.toLowerCase();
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
		const boundary = next === 0 || "/._-".includes(lower[next - 1]!);
		total += 1 + run * 3 + (boundary ? 6 : 0) + (next >= nameStart ? 2 : 0);
		at = next;
	}
	return total - lower.length * 0.05;
}

/** Best matches for `query`, best first. An empty query returns the first files. */
export function rankFiles(files: string[], query: string, limit = LIMIT): string[] {
	const needle = query.trim().toLowerCase().replace(/\s+/g, "");
	if (!needle) return files.slice(0, limit);
	const scored: [number, string][] = [];
	for (const file of files) {
		const value = score(file, needle);
		if (value !== null) scored.push([value, file]);
	}
	return scored
		.sort((a, b) => b[0] - a[0] || a[1].localeCompare(b[1]))
		.slice(0, limit)
		.map(([, file]) => file);
}

let openPalette: (() => void) | null = null;

/** Show the palette. The file list is fetched once per opening. */
export function quickOpen(files: RootApi, onPick: (path: string) => void) {
	if (openPalette) {
		openPalette(); // toggles: a second Cmd+P closes it
		return;
	}
	const input = h("input.palette-input", { type: "text", placeholder: "ファイル名で検索", spellcheck: "false" });
	const list = h("div.palette-list");
	const backdrop = h("div.palette-backdrop", null, h("div.palette", null, input, list));
	let all: string[] = [];
	let shown: string[] = [];
	let selected = 0;

	const close = () => {
		backdrop.remove();
		openPalette = null;
		overlayClosed();
	};
	const pick = (path: string | undefined) => {
		close();
		if (path) onPick(path);
	};
	const render = () => {
		shown = rankFiles(all, input.value);
		selected = Math.min(selected, Math.max(0, shown.length - 1));
		list.replaceChildren(
			...(shown.length
				? shown.map((path, index) => {
						const row = h(
							`div.palette-row${index === selected ? ".selected" : ""}`,
							null,
							h("span.tree-icon", { html: iconFor(path) }),
							h("span.palette-name", null, baseName(path)),
							h("span.palette-dir", null, dirName(path)),
						);
						row.addEventListener("click", () => pick(path));
						return row;
					})
				: [h("div.palette-empty", null, all.length ? "一致するファイルがありません" : "読み込み中…")]),
		);
		list.querySelector(".selected")?.scrollIntoView({ block: "nearest" });
	};

	input.addEventListener("input", () => {
		selected = 0;
		render();
	});
	input.addEventListener("keydown", (event) => {
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			selected = (selected + (event.key === "ArrowDown" ? 1 : -1) + shown.length) % Math.max(1, shown.length);
			render();
		} else if (event.key === "Enter") {
			event.preventDefault();
			pick(shown[selected]);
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
	overlayOpened();
	openPalette = close;
	render();
	input.focus();
	files
		.files()
		.then((found) => {
			all = found;
			if (openPalette === close) render();
		})
		.catch((error) => {
			close();
			toast(error instanceof Error ? error.message : String(error), "error");
		});
}
