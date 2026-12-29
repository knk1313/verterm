// Sidebar file tree. Directories load lazily; entries can be created, renamed,
// moved (drag and drop) and trashed, and carry git status marks. Files and
// folders dragged in from outside the app are copied in (file-import.ts).

import { type GitFileStatus, type GitStatus, gitStatusLabel, type TreeEntry } from "../shared/config";
import type { RootApi } from "./api";
import { h } from "./dom";
import { iconFor, icons } from "./icons";
import { draggingFiles, droppedItems, importDropped } from "./file-import";
import { nameInput } from "./name-input";
import { contextMenu, copyText, type MenuItem, toast } from "./overlay";
import { baseName, dirName } from "./paths";

/** A folder with more entries than this is cut off; drawing 50,000 rows helps nobody. */
const MAX_ROWS_PER_FOLDER = 1000;

type Editing =
	| { mode: "create-file" | "create-dir"; parent: string }
	| { mode: "rename"; path: string };

const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);

export class Explorer {
	private static count = 0;
	readonly el = h("nav.tree", { tabindex: "0", role: "tree", "aria-label": "ファイル" });
	/** Rows currently drawn, top to bottom (for keyboard navigation). */
	private visible: TreeEntry[] = [];
	/** The same rows by path, so a selection change touches two rows instead of redrawing all. */
	private rows = new Map<string, HTMLElement>();
	private selectedRow: HTMLElement | null = null;
	/** Row ids are unique per tree, so aria-activedescendant can point at the selected row. */
	private readonly idPrefix = `tree${++Explorer.count}-`;
	/** The root folder could not be read (gone, or not readable): not the same as empty. */
	private rootFailed = false;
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
		/** Moving or renaming an entry: why it may not be done now (null: it may), and what follows once it was. */
		private moves: {
			blocker(files: RootApi, from: string): string | null;
			moved(files: RootApi, from: string, to: string): void;
		} = { blocker: () => null, moved: () => {} },
	) {
		this.el.addEventListener("keydown", (event) => this.onKey(event));
		// Right-click / drop on empty space targets the root folder.
		this.el.addEventListener("contextmenu", (event) => {
			if (event.target === this.el) this.menu(event, null);
		});
		this.el.addEventListener("dragover", (event) => {
			if (event.target === this.el) this.dragOver(event, "");
		});
		this.el.addEventListener("dragleave", (event) => {
			// Left the tree (not just moved onto a row of it).
			if (!(event.relatedTarget instanceof Node && this.el.contains(event.relatedTarget))) this.showDropTarget(null);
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

	/** Whether a folder's rows show: it and every folder above it are open. */
	private shows(path: string): boolean {
		for (let dir = path; dir; dir = dirName(dir)) if (!this.expanded.has(dir)) return false;
		return true;
	}

	/** Whether the tree is on screen (not behind the search or changes panel, nor in a hidden column). */
	get onScreen(): boolean {
		return this.el.offsetWidth > 0;
	}

	/**
	 * Re-read the root and the open folders whose rows show. A folder left open inside a closed
	 * one is not read (it stays open, and is read again when the one above it is opened): every
	 * file brought to the front opens its folders, so over a session the tree asked for more and
	 * more folders nobody could see, every few seconds.
	 */
	async refresh() {
		const files = this.files;
		const paths = ["", ...[...this.expanded].filter((path) => this.shows(path))];
		const results = await Promise.all(
			paths.map(async (path) => [path, await files.tree(path).catch(() => null)] as const),
		);
		// The tree was pointed at another folder meanwhile (reset): these are the old folder's
		// listings, and arriving after the new one's they showed the wrong folder until the next poll.
		if (files !== this.files) return;
		for (const [path, entries] of results) {
			if (path === "") this.rootFailed = !entries;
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
		this.showSelection();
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
		this.showSelection();
		this.el.querySelector(".tree-row.selected")?.scrollIntoView({ block: "nearest" });
	}

	focus() {
		this.el.focus();
	}

	/** Arrow keys walk the visible rows; Enter opens, F2 renames, ContextMenu / Shift+F10 opens the menu. */
	private onKey(event: KeyboardEvent) {
		if (this.editing || event.metaKey || event.ctrlKey || event.altKey) return;
		const index = this.visible.findIndex((entry) => entry.path === this.selected);
		const current = this.visible[index];
		const move = (to: number) => {
			const next = this.visible[Math.max(0, Math.min(to, this.visible.length - 1))];
			if (!next) return;
			this.selected = next.path;
			this.showSelection();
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
			case "ContextMenu":
				this.keyboardMenu(current ?? null);
				break;
			case "F10":
				if (!event.shiftKey) return;
				this.keyboardMenu(current ?? null);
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
		const files = this.files;
		const blocked = operation.op === "move" ? this.moves.blocker(files, operation.path) : null;
		if (blocked) {
			toast(blocked, "error");
			return false;
		}
		try {
			await files.fs(operation);
			if (operation.op === "move") this.moves.moved(files, operation.path, operation.to);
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

	/** The context menu without a mouse: for the selected row (or the root), placed under the row. */
	private keyboardMenu(entry: TreeEntry | null) {
		const anchor = (entry && this.rows.get(entry.path)) || this.el;
		const rect = anchor.getBoundingClientRect();
		// Some engines (Chromium on Windows) also fire their own contextmenu event
		// once the Menu key is released. It would land on the menu just opened and
		// close it, so swallow it for a moment.
		const swallow = (event: Event) => {
			event.preventDefault();
			event.stopImmediatePropagation();
		};
		window.addEventListener("contextmenu", swallow, true);
		setTimeout(() => window.removeEventListener("contextmenu", swallow, true), 500);
		const y = anchor === this.el ? rect.top : rect.bottom;
		this.menu(new MouseEvent("contextmenu", { clientX: rect.left + 24, clientY: y }), entry);
	}

	/** Create an entry from the name field: a new file is selected and opened, a new folder selected. */
	private async create(mode: "create-file" | "create-dir", path: string) {
		if (!(await this.apply({ op: mode, path }))) return;
		this.select(path);
		if (mode === "create-file") this.onOpen(path);
	}

	private menu(event: MouseEvent, entry: TreeEntry | null) {
		const parent = entry ? (entry.dir ? entry.path : dirName(entry.path)) : "";
		const items: (MenuItem | "-")[] = [
			{ label: "新しいファイル", icon: icons.newFile, run: () => this.beginCreate("create-file", parent) },
			{ label: "新しいフォルダー", icon: icons.newFolder, run: () => this.beginCreate("create-dir", parent) },
		];
		if (entry) {
			const absolute = `${this.rootPath}/${entry.path}`;
			items.push(
				"-",
				{
					label: "名前の変更",
					icon: icons.pencil,
					run: () => {
						this.editing = { mode: "rename", path: entry.path };
						this.render();
					},
				},
				{ label: "ファイルマネージャーで表示", icon: icons.folderOpen, run: () => void this.apply({ op: "reveal", path: entry.path }) },
				{ label: "パスをコピー", icon: icons.copy, run: () => void copyText(absolute) },
				{ label: "相対パスをコピー", icon: icons.copy, run: () => void copyText(entry.path) },
				"-",
				{ label: "ゴミ箱に入れる", icon: icons.trash, danger: true, run: () => void this.apply({ op: "trash", path: entry.path }) },
			);
		}
		contextMenu(event, items);
	}

	/**
	 * Something dragged over `targetDir` ("" for the root). A row of this tree goes into folders
	 * only; files from outside are copied, as in VS Code, into the folder (a file row stands for
	 * its folder), which is lit up meanwhile.
	 */
	private dragOver(event: DragEvent, targetDir: string) {
		if (!draggingFiles(event)) {
			event.preventDefault();
			return;
		}
		event.preventDefault();
		if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
		this.showDropTarget(targetDir);
	}

	/** Light up the folder things would be copied into: its row, or the whole tree for the root. */
	private showDropTarget(dir: string | null) {
		const row = dir ? (this.rows.get(dir) ?? null) : null;
		for (const lit of this.el.querySelectorAll(".drop-target")) if (lit !== row) lit.classList.remove("drop-target");
		row?.classList.add("drop-target");
		// The root, or a folder whose row is not drawn: the tree itself.
		this.el.classList.toggle("drop-target", dir !== null && !row);
	}

	private drop(event: DragEvent, targetDir: string) {
		event.preventDefault();
		this.showDropTarget(null);
		if (draggingFiles(event) && event.dataTransfer) {
			// Read the items now: the event's data is gone once it returns.
			void this.copyIn(targetDir, droppedItems(event.dataTransfer));
			return;
		}
		const source = event.dataTransfer?.getData("application/x-verterm-path");
		if (!source || dirName(source) === targetDir || source === targetDir) return;
		void this.apply({ op: "move", path: source, to: join(targetDir, baseName(source)) });
	}

	/** Copy files dropped from outside into `dir`, then show them. */
	private async copyIn(dir: string, items: ReturnType<typeof droppedItems>) {
		if (items.length === 0) return;
		try {
			const result = await importDropped(this.files, dir, items);
			if (dir) this.expanded.add(dir);
			await this.refresh();
			const first = result.top[0];
			if (first) await this.reveal(first);
			const where = dir || baseName(this.rootPath) || "ルート";
			const renamed = result.renamed.length > 0 ? `（同じ名前があったため ${result.renamed.map((r) => `${r.from} → ${r.to}`).join("、")}）` : "";
			toast(`${where} に ${result.top.length} 項目をコピーしました${renamed}`);
		} catch (error) {
			// Some may have been copied before it failed: show them.
			await this.refresh();
			toast(`コピーできませんでした: ${error instanceof Error ? error.message : String(error)}`, "error");
		}
	}

	/** Text field shown in the tree while creating or renaming. */
	private inputRow(depth: number, initial: string, commit: (name: string) => Promise<unknown>): HTMLElement {
		const input = nameInput(initial, { select: "stem" }, (accept) => {
			// Ended by Enter or Escape (not by clicking elsewhere): the field is about to go with
			// the redraw, so the keyboard goes back to the tree rather than to nowhere.
			const keyboard = document.activeElement === input;
			const name = input.value.trim();
			this.editing = null;
			const back = () => {
				if (keyboard && !this.el.contains(document.activeElement)) this.el.focus({ preventScroll: true });
			};
			if (accept && name && name !== initial) {
				void commit(name).finally(() => {
					// Refused or failed before the tree was read again: the field must not stay, dead.
					if (input.isConnected && !this.editing) this.render();
					back();
				});
			} else {
				this.render();
				back();
			}
		});
		return h("div.tree-row.editing", { style: `padding-left:${8 + depth * 14}px` }, h("span.tree-chevron"), input);
	}

	/** What each drawn row was made from: a row that would come out the same is kept (its click, its drag, and the time to make it). */
	private readonly made = new WeakMap<HTMLElement, string>();
	private rowId = 0;

	private row(entry: TreeEntry, depth: number): HTMLElement {
		const open = entry.dir && this.expanded.has(entry.path);
		const status = this.git.get(entry.path);
		const key = JSON.stringify([entry.dir, depth, open, status, !status && entry.dir && this.gitFolders.has(entry.path)]);
		const drawn = this.rows.get(entry.path);
		if (drawn && this.made.get(drawn) === key) return drawn;
		const id = `${this.idPrefix}${this.rowId++}`;
		const row = h(
			"div.tree-row",
			{
				id,
				role: "treeitem",
				"aria-level": depth + 1,
				"aria-selected": "false",
				"aria-expanded": entry.dir ? String(open) : null,
				title: status ? `${entry.path} — ${gitStatusLabel(status)}` : entry.path,
				style: `padding-left:${8 + depth * 14}px`,
				draggable: "true",
			},
			h(`span.tree-chevron${open ? ".open" : ""}`, { html: entry.dir ? icons.chevron : "" }),
			h("span.tree-icon", { html: entry.dir ? (open ? icons.folderOpen : icons.folder) : iconFor(entry.path) }),
			h("span.tree-name", null, entry.name),
			status ? h("span.tree-git", null, status === "?" ? "U" : status === "U" ? "!" : status) : null,
			!status && entry.dir && this.gitFolders.has(entry.path) ? h("span.tree-git-dot") : null,
		);
		this.made.set(row, key);
		if (entry.dir) row.classList.add("dir");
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
			event.dataTransfer?.setData("application/x-verterm-path", entry.path);
			if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
		});
		// Rows of this tree go into folders; files from outside also onto a file, meaning its folder.
		const into = entry.dir ? entry.path : dirName(entry.path);
		row.addEventListener("dragover", (event) => {
			event.stopPropagation();
			if (draggingFiles(event)) return this.dragOver(event, into);
			if (!entry.dir) return;
			event.preventDefault();
			this.showDropTarget(null);
			row.classList.add("drop-target");
		});
		row.addEventListener("dragleave", () => row.classList.remove("drop-target"));
		row.addEventListener("drop", (event) => {
			event.stopPropagation();
			if (!entry.dir && !draggingFiles(event)) return;
			row.classList.remove("drop-target");
			this.drop(event, into);
		});
		return row;
	}

	/** Mark the selected row without redrawing the others. */
	private showSelection() {
		const row = (this.selected && this.rows.get(this.selected)) || null;
		if (row === this.selectedRow && row?.classList.contains("selected")) return;
		this.selectedRow?.classList.remove("selected");
		this.selectedRow?.setAttribute("aria-selected", "false");
		this.selectedRow = row;
		if (row) {
			row.classList.add("selected");
			row.setAttribute("aria-selected", "true");
			this.el.setAttribute("aria-activedescendant", row.id);
		} else {
			this.el.removeAttribute("aria-activedescendant");
		}
	}

	private render() {
		// Skip the DOM rebuild when a periodic refresh found nothing new, and
		// never rebuild under a text field the user is typing in.
		const signature = JSON.stringify([
			this.rootFailed,
			this.editing,
			[...this.expanded],
			[...this.children],
			[...this.git],
		]);
		const typing = this.editing && this.el.contains(document.activeElement) && this.el.querySelector(".name-input");
		if (signature !== this.signature && !typing) {
			this.signature = signature;
			this.redraw();
		}
		this.showSelection();
	}

	private redraw() {
		const rows: HTMLElement[] = [];
		const byPath = new Map<string, HTMLElement>();
		const visible: TreeEntry[] = [];
		const editing = this.editing;
		const walk = (parent: string, depth: number) => {
			if (editing && editing.mode !== "rename" && editing.parent === parent) {
				rows.push(
					this.inputRow(depth, "", (name) => this.create(editing.mode, join(parent, name))),
				);
			}
			const entries = this.children.get(parent) ?? [];
			for (const entry of entries.slice(0, MAX_ROWS_PER_FOLDER)) {
				if (editing?.mode === "rename" && editing.path === entry.path) {
					rows.push(
						this.inputRow(depth, entry.name, async (name) => {
							// A name, not a path: "x/", "../x" would leave the open tab on a path the tree does not show.
							if (name.includes("/")) {
								toast("名前に / は使えません。別のフォルダーへは、ドラッグで移動してください", "error");
								return;
							}
							const to = join(dirName(entry.path), name);
							// The renamed entry stays selected, under its new name.
							if (await this.apply({ op: "move", path: entry.path, to })) this.select(to);
						}),
					);
				} else {
					const row = this.row(entry, depth);
					rows.push(row);
					byPath.set(entry.path, row);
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
		this.rows = byPath;
		if (rows.length === 0) {
			const empty = this.rootFailed ? "フォルダーを読み込めません" : "ファイルがありません";
			rows.push(h("div.tree-empty", null, empty));
		}
		const scroll = this.el.scrollTop;
		const keep = new Set<Node>(rows);
		for (const old of [...this.el.childNodes]) if (!keep.has(old)) old.remove();
		let at = this.el.firstChild;
		for (const row of rows) {
			if (row === at) at = at.nextSibling;
			else this.el.insertBefore(row, at);
		}
		this.el.scrollTop = scroll;
	}
}
