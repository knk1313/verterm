// Files and folders dropped on the file tree from outside the app (Finder,
// Explorer, the desktop): copied into the folder they were dropped on, as in
// VS Code. The webview does not tell where on disk they came from, so their
// contents are read here and written through the server, inside the root it
// already guards (src/bun/roots.ts). A name already taken gets " 2", " 3"...
// before its extension, as Finder does when copying.

import type { RootApi } from "./api";

/** What was dropped, taken out of the event at once (its items are gone after it). */
export type Dropped = { name: string; file: () => Promise<File> } | { name: string; children: () => Promise<Dropped[]> };

const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);

/** Read a folder entry's children: readEntries hands them over in batches until an empty one. */
async function readFolder(entry: FileSystemDirectoryEntry): Promise<Dropped[]> {
	const reader = entry.createReader();
	const all: FileSystemEntry[] = [];
	for (;;) {
		const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
		if (batch.length === 0) break;
		all.push(...batch);
	}
	return all.map(fromEntry);
}

function fromEntry(entry: FileSystemEntry): Dropped {
	if (entry.isDirectory) return { name: entry.name, children: () => readFolder(entry as FileSystemDirectoryEntry) };
	return { name: entry.name, file: () => new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject)) };
}

/** Files (not text, not a row of the tree) are being dragged. */
export const draggingFiles = (event: DragEvent) => event.dataTransfer?.types.includes("Files") ?? false;

/** The dropped files and folders, read from the event while it lasts. */
export function droppedItems(transfer: DataTransfer): Dropped[] {
	const items: Dropped[] = [];
	for (const item of [...transfer.items]) {
		if (item.kind !== "file") continue;
		// A folder is only reachable as an entry. A file is taken as a File here, while the event lasts
		// (its entry's file() may never answer for one made in the page).
		const entry = item.webkitGetAsEntry?.();
		if (entry?.isDirectory) {
			items.push(fromEntry(entry));
			continue;
		}
		const file = item.getAsFile();
		if (file) items.push({ name: file.name, file: async () => file });
	}
	return items;
}

/** "notes.md" → "notes 2.md", "notes 3.md"...; a folder or a name without an extension gets it at the end. */
export function numbered(name: string, n: number, folder: boolean): string {
	const dot = folder ? -1 : name.lastIndexOf(".");
	return dot > 0 ? `${name.slice(0, dot)} ${n}${name.slice(dot)}` : `${name} ${n}`;
}

const taken = (files: RootApi, path: string) => files.stat(path).then(() => true, () => false);

/** A name not taken in `dir` yet. */
async function freeName(files: RootApi, dir: string, name: string, folder: boolean): Promise<string> {
	if (!(await taken(files, join(dir, name)))) return name;
	for (let n = 2; n < 1000; n++) {
		const next = numbered(name, n, folder);
		if (!(await taken(files, join(dir, next)))) return next;
	}
	throw new Error(`${name}: 空いている名前が見つかりません`);
}

export interface ImportResult {
	/** Files written. */
	files: number;
	/** Dropped names that were taken, and the names they were copied as. */
	renamed: { from: string; to: string }[];
	/** Paths (relative to the root) of what was dropped, as copied. */
	top: string[];
}

/** Copy what was dropped into `dir` (relative to the root; "" for the root itself). */
export async function importDropped(files: RootApi, dir: string, items: Dropped[]): Promise<ImportResult> {
	const result: ImportResult = { files: 0, renamed: [], top: [] };
	const copy = async (item: Dropped, path: string) => {
		if ("children" in item) {
			await files.fs({ op: "create-dir", path });
			for (const child of await item.children()) await copy(child, join(path, child.name));
		} else {
			await files.writeNew(path, await item.file());
			result.files++;
		}
	};
	for (const item of items) {
		const name = await freeName(files, dir, item.name, "children" in item);
		if (name !== item.name) result.renamed.push({ from: item.name, to: name });
		const path = join(dir, name);
		await copy(item, path);
		result.top.push(path);
	}
	return result;
}
