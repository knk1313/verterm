// Find bar: the search box, match counter and previous / next / close buttons.
//
// createFindBar searches rendered content (Markdown preview, PDF text layer,
// diffs); matches are painted with the CSS Custom Highlight API, so the DOM is
// never modified. Terminals plug their own matcher into createFindUi (see
// terminal-search.ts). (The code editor uses CodeMirror's own search instead.)

import { h, iconButton, keepKeyboard } from "./dom";
import { icons } from "./icons";
import { composing } from "./ime";

const ALL = "verterm-find";
const CURRENT = "verterm-find-current";
/** At most this many matches are collected. */
export const MAX_MATCHES = 5000;

export interface FindBar {
	open(): void;
	/** `quietly`: without giving the keyboard back to what is searched. */
	close(quietly?: boolean): void;
	/** Run a search programmatically; resolves to the number of matches. */
	search(query: string): Promise<number>;
	/** Move to the next (1) or previous (-1) match, as Enter and Shift+Enter do. */
	step(delta: 1 | -1): void;
}

export interface FindOptions {
	/** Runs before each search, e.g. to materialise text that is rendered lazily. */
	prepare?(): Promise<void>;
}

/** What a find bar searches: collects matches and shows one of them. */
export interface FindEngine {
	/** Runs before each search (lazily rendered text). */
	prepare?(): Promise<void>;
	/** Collect the matches for `query` ("" = none); returns how many. */
	collect(query: string): number;
	/** Make match `index` the current one: mark it and bring it into view. */
	reveal(index: number): void;
	/** Remove every mark (the bar closed, or nothing matches). */
	clear(): void;
	/** The searched content changed since collect(): Enter collects again before moving. */
	stale?(): boolean;
}

export interface FindUiOptions {
	/** The bar was closed (Esc, the close button; `quietly`: by the page, which keeps the keyboard where it is). */
	onClose?(quietly: boolean): void;
}

function collectRanges(scope: HTMLElement, query: string): Range[] {
	// Matched on the text as it is, ignoring case: lower-casing it first can change
	// its length ("İ" becomes two characters), and the offsets would then miss the node.
	const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
	const ranges: Range[] = [];
	const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		for (const found of (node.nodeValue ?? "").matchAll(pattern)) {
			const range = document.createRange();
			range.setStart(node, found.index);
			range.setEnd(node, found.index + found[0].length);
			ranges.push(range);
			if (ranges.length >= MAX_MATCHES) return ranges;
		}
	}
	return ranges;
}

/**
 * @param host   positioned element the bar is attached to (top-right corner)
 * @param engine what is searched and how matches are shown
 */
export function createFindUi(host: HTMLElement, engine: FindEngine, options: FindUiOptions = {}): FindBar {
	const input = h("input.field.find-input", { type: "text", placeholder: "検索", spellcheck: "false" });
	const count = h("span.find-count", { role: "status", "aria-live": "polite" });
	let total = 0;
	let current = -1;
	let generation = 0;
	let query = "";
	let timer = 0;

	const go = (delta: number) => {
		if (query && engine.stale?.()) {
			// Keep the position: earlier matches keep their index when content is appended.
			total = engine.collect(query);
			current = Math.min(current, total - 1);
			if (total === 0) {
				count.textContent = "0 件";
				engine.clear();
				return;
			}
		}
		if (total === 0) return;
		// No match was current (the last search found none): back steps to the last one.
		if (current < 0 && delta < 0) current = 0;
		current = (current + delta + total) % total;
		count.textContent = `${current + 1} / ${total}`;
		engine.reveal(current);
	};

	const search = async (text: string): Promise<number> => {
		const mine = ++generation;
		if (text) await engine.prepare?.();
		if (mine !== generation) return total;
		query = text;
		total = text ? engine.collect(text) : 0;
		current = -1;
		count.textContent = text ? (total ? "" : "0 件") : "";
		if (total > 0) go(1);
		else engine.clear();
		return total;
	};

	const close = (quietly = false) => {
		clearTimeout(timer); // a search typed just before closing must not run afterwards
		generation++;
		total = 0;
		query = "";
		engine.clear();
		bar.hidden = true;
		options.onClose?.(quietly);
	};

	input.addEventListener("input", () => {
		clearTimeout(timer);
		timer = window.setTimeout(() => void search(input.value), 120);
	});
	input.addEventListener("keydown", (event) => {
		// Enter confirms the IME conversion, not a search step (see ime.ts).
		if (composing(event)) return;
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
		iconButton(icons.close, "閉じる (Esc)", () => close()),
	);
	keepKeyboard(bar);
	host.append(bar);

	return {
		open() {
			bar.hidden = false;
			input.focus();
			input.select();
			if (input.value) void search(input.value);
		},
		close,
		search(text) {
			input.value = text;
			bar.hidden = false;
			return search(text);
		},
		step: (delta) => go(delta),
	};
}

/**
 * @param host   positioned element the bar is attached to (top-right corner)
 * @param scope  returns the element whose text is searched
 */
export function createFindBar(host: HTMLElement, scope: () => HTMLElement, options: FindOptions = {}): FindBar {
	let ranges: Range[] = [];
	let current = -1;

	const paint = () => {
		if (!("highlights" in CSS)) return; // very old webview: counting still works
		CSS.highlights.delete(ALL);
		CSS.highlights.delete(CURRENT);
		if (ranges.length === 0) return;
		CSS.highlights.set(ALL, new Highlight(...ranges));
		const active = ranges[current];
		if (active) CSS.highlights.set(CURRENT, new Highlight(active));
	};

	return createFindUi(host, {
		prepare: options.prepare,
		collect(query) {
			ranges = collectRanges(scope(), query);
			current = -1;
			return ranges.length;
		},
		reveal(index) {
			current = index;
			paint();
			const target = ranges[current]?.startContainer.parentElement;
			target?.scrollIntoView({ block: "center", inline: "nearest" });
		},
		clear() {
			ranges = [];
			current = -1;
			paint();
		},
		// The text searched was drawn again since (a preview following its file, a zoom): the
		// marks point into what is no longer on the page, so the next step searches anew.
		stale: () => ranges.length > 0 && !ranges[0]!.startContainer.isConnected,
	});
}
