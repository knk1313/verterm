// Sidebar file tree. Directories load lazily; entries can be created, renamed,
// moved (drag and drop) and trashed, and carry git status marks.

import type { GitFileStatus, GitStatus, TreeEntry } from "../shared/config";
import type { RootApi } from "./api";
import { h } from "./dom";
import { iconFor, icons } from "./icons";
import { contextMenu, copyText, type MenuItem, toast } from "./overlay";
import { baseName, dirName } from "./paths";

/** A folder with more entries than this is cut off; drawing 50,000 rows helps nobody. */
const MAX_ROWS_PER_FOLDER = 1000;

type Editing =
	| { mode: "create-file" | "create-dir"; parent: string }
	| { mode: "rename"; path: string };

const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);

export class Explorer {
	readonly el = h("nav.tree", { tabindex: "0" });
	/** Rows currently drawn, top to bottom (for keyboard navigation). */
	private visible: TreeEntry[] = [];
	private expanded = new Set<string>();
	private children = new Map<string, TreeEntry[]>();
	private selected: string | null = null;
	private editing: Editing | null = null;
	private git = new Map<string, GitFileStatus["status"]>();
	/** Folders that contain a change. */
	private gitFolders = new Set<string>();
	private signature = "";

	constructor(
		private files: RootApi,
		private rootPath: string,
		private onOpen: (path: string) => void,
		/** Escape was pressed in the tree: hand the keyboard back. */
		private onLeave: () => void = () => {},
	) {
		this.el.addEventListener("keydown", (event) => this.onKey(event));
		// Right-click / drop on empty space targets the root folder.
		this.el.addEventListener("contextmenu", (event) => {
			if (event.target === this.el) this.menu(event, null);
		});
		this.el.addEventListener("dragover", (event) => {
			if (event.target === this.el) event.preventDefault();
		});
		this.el.addEventListener("drop", (event) => {
			if (event.target === this.el) this.drop(event, "");
		});
	}

	/** Point the tree at another folder, dropping all cached listings. */
	async reset(files: RootApi, rootPath: string) {
		this.files = files;
		this.rootPath = rootPath;
		this.expanded.clear();
		this.children.clear();
		this.selected = null;
		this.editing = null;
		this.git.clear();
		this.gitFolders.clear();
		await this.refresh();
	}

	/** Re-read the root and every expanded directory. */
	async refresh() {
		const paths = ["", ...this.expanded];
		const results = await Promise.all(
			paths.map(async (path) => [path, await this.files.tree(path).catch(() => null)] as const),
		);
		for (const [path, entries] of results) {
			if (entries) this.children.set(path, entries);
			else {
				this.children.delete(path);
				this.expanded.delete(path);
			}
		}
		this.render();
	}

	select(path: string | null) {
		if (this.selected === path) return;
		this.selected = path;
		this.render();
	}

	/** Select a file and make it visible: expand its folders and scroll to it. */
	async reveal(path: string | null) {
		if (this.selected === path) return;
		this.selected = path;
		if (path) {
			let missing = false;
			for (let dir = dirName(path); dir; dir = dirName(dir)) {
				if (!this.expanded.has(dir)) missing = true;
				this.expanded.add(dir);
			}
			if (missing) await this.refresh();
		}
		this.render();
		this.el.querySelector(".tree-row.selected")?.scrollIntoView({ block: "nearest" });
	}

	focus() {
		this.el.focus();
	}

	/** Arrow keys walk the visible rows; Enter opens, F2 renames. */
	private onKey(event: KeyboardEvent) {
		if (this.editing || event.metaKey || event.ctrlKey || event.altKey) return;
		const index = this.visible.findIndex((entry) => entry.path === this.selected);
		const current = this.visible[index];
		const move = (to: number) => {
			const next = this.visible[Math.max(0, Math.min(to, this.visible.length - 1))];
			if (!next) return;
			this.selected = next.path;
			this.render();
			this.el.querySelector(".tree-row.selected")?.scrollIntoView({ block: "nearest" });
		};
		switch (event.key) {
			case "ArrowDown":
				move(index + 1);
				break;
			case "ArrowUp":
				move(index < 0 ? 0 : index - 1);
				break;
			case "ArrowRight":
				if (current?.dir && !this.expanded.has(current.path)) void this.toggle(current.path);
				else move(index + 1);
				break;
			case "ArrowLeft":
				if (current?.dir && this.expanded.has(current.path)) void this.toggle(current.path);
				else if (current) {
					const parent = dirName(current.path);
					if (parent) move(this.visible.findIndex((entry) => entry.path === parent));
				}
				break;
			case "Enter":
				if (current?.dir) void this.toggle(current.path);
				else if (current) this.onOpen(current.path);
				break;
			case "Escape":
				this.onLeave();
				break;
			case "F2":
				if (current) {
					this.editing = { mode: "rename", path: current.path };
					this.render();
				}
				break;
			default:
				return;
		}
		event.preventDefault();
	}

	setGitStatus(status: GitStatus | null) {
		this.git.clear();
		this.gitFolders.clear();
		for (const file of status?.files ?? []) {
			this.git.set(file.path, file.status);
			for (let dir = dirName(file.path); dir; dir = dirName(dir)) this.gitFolders.add(dir);
		}
		this.render();
	}

	/** Start naming a new entry inside `parent` (used by the context menu and tests). */
	beginCreate(mode: "create-file" | "create-dir", parent: string) {
		this.editing = { mode, parent };
		if (parent) this.expanded.add(parent);
		void this.refresh();
	}

	/** As `beginCreate`, next to the selected row: inside a folder, beside a file. */
	beginCreateHere(mode: "create-file" | "create-dir") {
		const entry = this.visible.find((row) => row.path === this.selected);
		this.beginCreate(mode, entry ? (entry.dir ? entry.path : dirName(entry.path)) : "");
	}

	/** Run a file operation, then re-read the tree. Errors are shown, not thrown. */
	async apply(operation: Parameters<RootApi["fs"]>[0]): Promise<boolean> {
		try {
			await this.files.fs(operation);
			await this.refresh();
			return true;
		} catch (error) {
			toast(error instanceof Error ? error.message : String(error), "error");
			return false;
		}
	}

	private async toggle(path: string) {
		if (this.expanded.has(path)) {
			this.expanded.delete(path);
			this.render();
		} else {
			this.expanded.add(path);
			await this.refresh();
		}
	}

	private menu(event: MouseEvent, entry: TreeEntry | null) {
		const parent = entry ? (entry.dir ? entry.path : dirName(entry.path)) : "";
		const items: (MenuItem | "-")[] = [
			{ label: "新しいファイル", run: () => this.beginCreate("create-file", parent) },
			{ label: "新しいフォルダー", run: () => this.beginCreate("create-dir", parent) },
		];
		if (entry) {
			const absolute = `${this.rootPath}/${entry.path}`;
			items.push(
				"-",
				{
					label: "名前の変更",
					run: () => {
						this.editing = { mode: "rename", path: entry.path };
						this.render();
					},
				},
				{ label: "ファイルマネージャーで表示", run: () => void this.apply({ op: "reveal", path: entry.path }) },
				{ label: "パスをコピー", run: () => void copyText(absolute) },
				{ label: "相対パスをコピー", run: () => void copyText(entry.path) },
				"-",
				{ label: "ゴミ箱に入れる", danger: true, run: () => void this.apply({ op: "trash", path: entry.path }) },
			);
		}
		contextMenu(event, items);
	}

	private drop(event: DragEvent, targetDir: string) {
		event.preventDefault();
		const source = event.dataTransfer?.getData("application/x-green-path");
		if (!source || dirName(source) === targetDir || source === targetDir) return;
		void this.apply({ op: "move", path: source, to: join(targetDir, baseName(source)) });
	}

	/** Text field shown in the tree while creating or renaming. */
	private inputRow(depth: number, initial: string, commit: (name: string) => void): HTMLElement {
		const input = h("input.tree-input", { type: "text", value: initial, spellcheck: "false" });
		let done = false;
		const finish = (accept: boolean) => {
			if (done) return;
			done = true;
			const name = input.value.trim();
			this.editing = null;
			if (accept && name && name !== initial) commit(name);
			else this.render();
		};
		input.addEventListener("keydown", (event) => {
			event.stopPropagation();
			if (event.key === "Enter") finish(true);
			else if (event.key === "Escape") finish(false);
		});
		input.addEventListener("blur", () => finish(true));
		// Focus once the row is in the document; select the name without its extension.
		queueMicrotask(() => {
			input.focus();
			const dot = initial.lastIndexOf(".");
			input.setSelectionRange(0, dot > 0 ? dot : initial.length);
		});
		return h("div.tree-row.editing", { style: `padding-left:${8 + depth * 14}px` }, h("span.tree-chevron"), input);
	}

	private row(entry: TreeEntry, depth: number): HTMLElement {
		const open = entry.dir && this.expanded.has(entry.path);
		const status = this.git.get(entry.path);
		const row = h(
			"div.tree-row",
			{ title: entry.path, style: `padding-left:${8 + depth * 14}px`, draggable: "true" },
			h(`span.tree-chevron${open ? ".open" : ""}`, { html: entry.dir ? icons.chevron : "" }),
			h("span.tree-icon", { html: entry.dir ? (open ? icons.folderOpen : icons.folder) : iconFor(entry.path) }),
			h("span.tree-name", null, entry.name),
			status ? h("span.tree-git", null, status === "?" ? "U" : status) : null,
			!status && entry.dir && this.gitFolders.has(entry.path) ? h("span.tree-git-dot") : null,
		);
		if (entry.dir) row.classList.add("dir");
		if (entry.path === this.selected) row.classList.add("selected");
		if (status) row.classList.add(`git-${status === "?" ? "untracked" : status}`);

		row.addEventListener("click", () => {
			if (entry.dir) {
				void this.toggle(entry.path);
			} else {
				this.select(entry.path);
				this.onOpen(entry.path);
			}
		});
		row.addEventListener("contextmenu", (event) => this.menu(event, entry));
		row.addEventListener("dragstart", (event) => {
			event.dataTransfer?.setData("application/x-green-path", entry.path);
			if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
		});
		if (entry.dir) {
			row.addEventListener("dragover", (event) => {
				event.preventDefault();
				row.classList.add("drop-target");
			});
			row.addEventListener("dragleave", () => row.classList.remove("drop-target"));
			row.addEventListener("drop", (event) => {
				row.classList.remove("drop-target");
				this.drop(event, entry.path);
			});
		}
		return row;
	}

	private render() {
		// Skip the DOM rebuild when a periodic refresh found nothing new, and
		// never rebuild under a text field the user is typing in.
		const signature = JSON.stringify([this.selected, this.editing, [...this.expanded], [...this.children], [...this.git]]);
		if (signature === this.signature) return;
		if (this.editing && this.el.contains(document.activeElement) && this.el.querySelector(".tree-input")) return;
		this.signature = signature;

		const rows: HTMLElement[] = [];
		const visible: TreeEntry[] = [];
		const editing = this.editing;
		const walk = (parent: string, depth: number) => {
			if (editing && editing.mode !== "rename" && editing.parent === parent) {
				rows.push(
					this.inputRow(depth, "", (name) => void this.apply({ op: editing.mode, path: join(parent, name) })),
				);
			}
			const entries = this.children.get(parent) ?? [];
			for (const entry of entries.slice(0, MAX_ROWS_PER_FOLDER)) {
				if (editing?.mode === "rename" && editing.path === entry.path) {
					rows.push(
						this.inputRow(depth, entry.name, (name) =>
							void this.apply({ op: "move", path: entry.path, to: join(dirName(entry.path), name) }),
						),
					);
				} else {
					rows.push(this.row(entry, depth));
					visible.push(entry);
				}
				if (entry.dir && this.expanded.has(entry.path)) walk(entry.path, depth + 1);
			}
			if (entries.length > MAX_ROWS_PER_FOLDER) {
				rows.push(
					h(
						"div.tree-empty",
						{ style: `padding-left:${22 + depth * 14}px` },
						`ほか ${entries.length - MAX_ROWS_PER_FOLDER} 件（クイックオープンで探せます）`,
					),
				);
			}
		};
		walk("", 0);
		this.visible = visible;
		if (rows.length === 0) rows.push(h("div.tree-empty", null, "ファイルがありません"));
		const scroll = this.el.scrollTop;
		this.el.replaceChildren(...rows);
		this.el.scrollTop = scroll;
	}
}
