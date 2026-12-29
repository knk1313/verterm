// The editor's find and replace bar (⌘F), made of the app's own parts in place of CodeMirror's.
// CodeMirror still does the searching: this only sets its query and runs its commands.

import { closeSearchPanel, findNext, findPrevious, getSearchQuery, replaceAll, replaceNext, SearchQuery, search, setSearchQuery } from "@codemirror/search";
import { type EditorView, type Panel, runScopeHandlers } from "@codemirror/view";
import { h, iconButton, keepKeyboard, textButton, toggleButton } from "../dom";
import { icons } from "../icons";
import { composing } from "../ime";

/** Counting stops here: a letter in a large file has more matches than anyone reads the number of. */
const MAX_COUNT = 999;
const COUNT_DELAY_MS = 120;

function createPanel(view: EditorView): Panel {
	let query = getSearchQuery(view.state);
	let timer = 0;
	const commit = (change: Partial<{ search: string; replace: string; caseSensitive: boolean; regexp: boolean }>) => {
		const { search: text, replace, caseSensitive, regexp } = query;
		const spec = { search: text, replace, caseSensitive, regexp, ...change };
		// As typed, unless it is a regular expression: CodeMirror otherwise reads \n, \r and \t as the
		// characters they stand for, and "\textbf" or "\ref" (TeX) found nothing.
		const next = new SearchQuery({ ...spec, literal: !spec.regexp });
		if (!next.eq(query)) view.dispatch({ effects: setSearchQuery.of(next) });
	};
	const field = (label: string, key: "search" | "replace", onEnter: (event: KeyboardEvent) => void) => {
		const input = h("input.field.editor-find-input", { type: "text", placeholder: label, "aria-label": label, spellcheck: "false" });
		input.value = query[key];
		input.addEventListener("input", () => commit({ [key]: input.value }));
		input.addEventListener("keydown", (event) => {
			if (event.key !== "Enter" || composing(event)) return; // the Enter that confirms a conversion is not a search
			event.preventDefault();
			onEnter(event);
		});
		return input;
	};
	const find = field("検索", "search", (event) => (event.shiftKey ? findPrevious : findNext)(view));
	find.setAttribute("main-field", "true"); // where openSearchPanel puts the keyboard
	const replacement = field("置き換える文字", "replace", () => replaceNext(view));
	const count = h("span.find-count", { role: "status" });
	const recount = () => {
		clearTimeout(timer);
		timer = window.setTimeout(() => {
			if (!query.search) return void (count.textContent = "");
			if (!query.valid) return void (count.textContent = "式の誤り");
			let found = 0;
			const cursor = query.getCursor(view.state);
			while (found <= MAX_COUNT && !cursor.next().done) found++;
			count.textContent = found > MAX_COUNT ? `${MAX_COUNT}+ 件` : `${found} 件`;
		}, COUNT_DELAY_MS);
	};
	const caseToggle = toggleButton("Aa", "大文字と小文字を区別", query.caseSensitive, (on) => commit({ caseSensitive: on }));
	const regexToggle = toggleButton(".*", "正規表現", query.regexp, (on) => commit({ regexp: on }));
	const dom = h(
		"div.editor-find",
		null,
		h(
			"div.editor-find-row",
			null,
			find,
			caseToggle.el,
			regexToggle.el,
			count,
			iconButton(icons.back, "前へ (Shift+Enter)", () => findPrevious(view)),
			iconButton(icons.forward, "次へ (Enter)", () => findNext(view)),
			iconButton(icons.close, "閉じる (Esc)", () => closeSearchPanel(view)),
		),
		view.state.readOnly ? null : h("div.editor-find-row", null, replacement, textButton("置換", () => replaceNext(view)), textButton("すべて置換", () => replaceAll(view))),
	);
	dom.addEventListener("keydown", (event) => {
		if (!composing(event) && runScopeHandlers(view, event, "search-panel")) event.preventDefault();
	});
	keepKeyboard(dom);
	recount();
	return {
		dom,
		top: true,
		mount: () => find.select(),
		update(update) {
			const next = getSearchQuery(update.state);
			if (!next.eq(query)) {
				query = next;
				if (find.value !== next.search) find.value = next.search;
				if (replacement.value !== next.replace) replacement.value = next.replace;
				caseToggle.set(next.caseSensitive);
				regexToggle.set(next.regexp);
				recount();
			} else if (update.docChanged) recount();
		},
		destroy: () => clearTimeout(timer),
	};
}

export const editorSearch = search({ top: true, literal: true, createPanel });
