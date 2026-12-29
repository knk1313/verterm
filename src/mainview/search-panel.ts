// Sidebar panel: full-text search across the current workspace.

import type { SearchResult } from "../shared/config";
import type { RootApi } from "./api";
import { badge, h, toggleButton } from "./dom";
import { iconFor } from "./icons";
import { composing } from "./ime";
import { baseName, dirName } from "./paths";

export interface SearchHost {
	files(): RootApi;
	/** Open a match. `files`: the folder that was searched (what files() gave when the search ran). */
	open(files: RootApi, path: string, line: number, column: number, length: number): void;
}

export class SearchPanel {
	readonly el = h("section.side-panel");
	private input = h("input.field.side-input", { type: "text", placeholder: "検索", spellcheck: "false" });
	private summary = h("div.search-summary", { role: "status", "aria-live": "polite" });
	private results = h("div.search-results");
	private caseSensitive = false;
	private regex = false;
	private generation = 0;
	private timer = 0;
	/** The result opened last: ArrowDown from the box goes on from it. */
	private opened: HTMLElement | null = null;

	constructor(private host: SearchHost) {
		const toggle = (label: string, title: string, set: (value: boolean) => void) =>
			toggleButton(label, title, false, (on) => {
				set(on);
				void this.run();
			}).el;
		this.el.append(
			h(
				"div.search-box",
				null,
				this.input,
				toggle("Aa", "大文字と小文字を区別", (value) => (this.caseSensitive = value)),
				toggle(".*", "正規表現", (value) => (this.regex = value)),
			),
			this.summary,
			this.results,
		);
		this.input.addEventListener("input", () => {
			clearTimeout(this.timer);
			this.timer = window.setTimeout(() => void this.run(), 250);
		});
		this.input.addEventListener("keydown", (event) => {
			if (composing(event)) return; // the Enter that confirms a conversion is not a search
			if (event.key === "Enter") {
				clearTimeout(this.timer);
				void this.run();
			} else if (event.key === "ArrowDown") {
				event.preventDefault();
				(this.opened?.isConnected ? this.opened : this.results.querySelector<HTMLElement>(".search-match"))?.focus();
			}
		});
		// Up and down walk the results; up from the first goes back to the box.
		this.results.addEventListener("keydown", (event) => {
			if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
			const rows = [...this.results.querySelectorAll<HTMLElement>(".search-match")];
			const at = rows.indexOf(document.activeElement as HTMLElement);
			if (at < 0) return;
			event.preventDefault();
			const next = at + (event.key === "ArrowDown" ? 1 : -1);
			if (next < 0) this.input.focus();
			else rows[Math.min(next, rows.length - 1)]!.focus();
		});
	}

	focus() {
		this.input.focus();
		this.input.select();
	}

	/** Search for `query` (defaults to the box's text) and render the matches. */
	async run(query = this.input.value): Promise<SearchResult | null> {
		this.input.value = query;
		const mine = ++this.generation;
		if (!query) {
			this.summary.textContent = "";
			this.results.replaceChildren();
			return null;
		}
		this.summary.textContent = "検索中…";
		// The folder searched: a result opens in it, also after another workspace came to the front.
		const files = this.host.files();
		try {
			const result = await files.search(query, { caseSensitive: this.caseSensitive, regex: this.regex });
			if (mine !== this.generation) return null; // superseded by a newer query
			this.render(result, files);
			return result;
		} catch (error) {
			if (mine === this.generation) {
				this.summary.textContent = error instanceof Error ? error.message : String(error);
				this.results.replaceChildren();
			}
			return null;
		}
	}

	private render(result: SearchResult, files: RootApi) {
		this.summary.textContent =
			result.matchCount === 0
				? // The listing may have stopped early (outside a repository, see files.ts): "none" may be wrong then.
					`見つかりません${result.truncated ? "（ファイルが多いため、一部のファイルだけを探しました）" : ""}`
				: `${result.files.length} ファイル、${result.matchCount} 件${result.truncated ? "（上限に達したため一部のみ）" : ""}`;
		this.results.replaceChildren(
			...result.files.map((file) => {
				const group = h(
					"div.search-file",
					null,
					h(
						"div.search-file-head",
						{ title: file.path },
						h("span.tree-icon", { html: iconFor(file.path) }),
						h("span.search-file-name", null, baseName(file.path)),
						h("span.search-file-dir", null, dirName(file.path)),
						badge(String(file.matches.length)),
					),
				);
				for (const match of file.matches) {
					const before = match.text.slice(0, match.textColumn);
					const hit = match.text.slice(match.textColumn, match.textColumn + match.length);
					const after = match.text.slice(match.textColumn + match.length);
					// A button, so Tab reaches it and Enter or Space opens it.
					const row = h(
						"button.search-match",
						{ type: "button", title: `${file.path}:${match.line}` },
						h("span.search-line", null, String(match.line)),
						h("span.search-text", null, before.trimStart(), h("mark", null, hit), after),
					);
					row.addEventListener("click", () => {
						this.opened?.removeAttribute("aria-current");
						this.opened = row;
						row.setAttribute("aria-current", "true");
						this.host.open(files, file.path, match.line, match.column, match.length);
					});
					group.append(row);
				}
				return group;
			}),
		);
	}
}
