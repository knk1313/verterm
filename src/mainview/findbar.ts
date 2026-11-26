// Find-in-page for rendered content (Markdown preview, PDF text layer, diffs).
// Matches are painted with the CSS Custom Highlight API, so the DOM is never
// modified. (The code editor uses CodeMirror's own search instead.)

import { h, iconButton } from "./dom";
import { icons } from "./icons";

const ALL = "verterm-find";
const CURRENT = "verterm-find-current";

export interface FindBar {
	open(): void;
	close(): void;
	/** Run a search programmatically; resolves to the number of matches. */
	search(query: string): Promise<number>;
}

export interface FindOptions {
	/** Runs before each search, e.g. to materialise text that is rendered lazily. */
	prepare?(): Promise<void>;
}

function collectRanges(scope: HTMLElement, query: string): Range[] {
	const needle = query.toLowerCase();
	const ranges: Range[] = [];
	const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		const text = (node.nodeValue ?? "").toLowerCase();
		for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) {
			const range = document.createRange();
			range.setStart(node, at);
			range.setEnd(node, at + needle.length);
			ranges.push(range);
			if (ranges.length >= 5000) return ranges;
		}
	}
	return ranges;
}

/**
 * @param host   positioned element the bar is attached to (top-right corner)
 * @param scope  returns the element whose text is searched
 */
export function createFindBar(host: HTMLElement, scope: () => HTMLElement, options: FindOptions = {}): FindBar {
	const input = h("input.find-input", { type: "text", placeholder: "検索", spellcheck: "false" });
	const count = h("span.find-count", { role: "status", "aria-live": "polite" });
	let ranges: Range[] = [];
	let current = -1;
	let generation = 0;

	const paint = () => {
		if (!("highlights" in CSS)) return; // very old webview: counting still works
		CSS.highlights.delete(ALL);
		CSS.highlights.delete(CURRENT);
		if (ranges.length === 0) return;
		CSS.highlights.set(ALL, new Highlight(...ranges));
		const active = ranges[current];
		if (active) CSS.highlights.set(CURRENT, new Highlight(active));
	};

	const go = (delta: number) => {
		if (ranges.length === 0) return;
		current = (current + delta + ranges.length) % ranges.length;
		count.textContent = `${current + 1} / ${ranges.length}`;
		paint();
		const target = ranges[current]!.startContainer.parentElement;
		target?.scrollIntoView({ block: "center", inline: "nearest" });
	};

	const search = async (query: string): Promise<number> => {
		const mine = ++generation;
		if (query) await options.prepare?.();
		if (mine !== generation) return ranges.length;
		ranges = query ? collectRanges(scope(), query) : [];
		current = -1;
		count.textContent = query ? (ranges.length ? "" : "0 件") : "";
		if (ranges.length > 0) go(1);
		else paint();
		return ranges.length;
	};

	const close = () => {
		generation++;
		ranges = [];
		paint();
		bar.hidden = true;
	};

	let timer = 0;
	input.addEventListener("input", () => {
		clearTimeout(timer);
		timer = window.setTimeout(() => void search(input.value), 120);
	});
	input.addEventListener("keydown", (event) => {
		if (event.key === "Enter") {
			event.preventDefault();
			go(event.shiftKey ? -1 : 1);
		} else if (event.key === "Escape") {
			event.preventDefault();
			close();
		}
	});

	const bar = h(
		"div.find-bar",
		{ hidden: true },
		input,
		count,
		iconButton(icons.back, "前へ (Shift+Enter)", () => go(-1)),
		iconButton(icons.forward, "次へ (Enter)", () => go(1)),
		iconButton(icons.close, "閉じる (Esc)", close),
	);
	host.append(bar);

	return {
		open() {
			bar.hidden = false;
			input.focus();
			input.select();
			if (input.value) void search(input.value);
		},
		close,
		search(query) {
			input.value = query;
			bar.hidden = false;
			return search(query);
		},
	};
}
