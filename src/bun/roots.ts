// The folders the view is allowed to read, addressed by a short id.
// The first is the launch workspace; more are added by the native folder
// dialog, by a terminal's working directory (the workspace follows `cd`) and
// by restoring a session. Every file request is resolved against one of them.

import { lstatSync, realpathSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import type { VertermConfig, RootInfo, TreeEntry } from "../shared/config";
import { findGitRepo, gitBranch } from "./git-repo";

/**
 * Whether `path` is `root` itself or somewhere below it. Both must be
 * absolute and already resolved (realpath, when symbolic links matter).
 */
export function isInside(root: string, path: string): boolean {
	return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * What cannot be in one segment of a path. A backslash separates folders on Windows
 * only: on macOS and Linux it is an ordinary character of a file name (a\b.txt).
 */
const NOT_A_NAME = process.platform === "win32" ? /[\\/\0]/ : /[/\0]/;

/** The tree's order of names (file2 before file10). One collator: the tree is listed again every few seconds. */
const byName = new Intl.Collator(undefined, { numeric: true });

export class RootRegistry {
	private roots = new Map<string, string>();

	/** Register a folder (idempotent) and return its id. */
	add(path: string): string {
		const real = realpathSync(path);
		for (const [id, existing] of this.roots) if (existing === real) return id;
		const id = `r${this.roots.size + 1}`;
		this.roots.set(id, real);
		return id;
	}

	path(id: string | null): string | null {
		return this.roots.get(id ?? "") ?? null;
	}

	/** Resolve a root-relative path, refusing anything outside that root. */
	resolve(id: string | null, relative: string): string | null {
		const root = this.path(id);
		if (!root) return null;
		let real: string;
		try {
			real = realpathSync(resolve(root, relative || ".")); // follows symlinks
		} catch {
			return null;
		}
		return isInside(root, real) ? real : null;
	}

	/**
	 * Resolve an existing entry without following a symbolic link in its last
	 * segment: trashing or renaming a link acts on the link, not on what it
	 * points to (which may even be outside the root). The parent is resolved
	 * (and checked) as usual.
	 */
	resolveEntry(id: string | null, relative: string): string | null {
		const parts = relative.split("/").filter(Boolean);
		const name = parts.pop();
		if (!name || name === "." || name === ".." || NOT_A_NAME.test(name)) return null;
		const parent = this.resolve(id, parts.join("/"));
		if (!parent) return null;
		const target = join(parent, name);
		try {
			lstatSync(target);
		} catch {
			return null;
		}
		return target;
	}

	/**
	 * Resolve a path that may not exist yet (new file, rename target): its
	 * parent must exist inside the root and the last segment must be a plain name.
	 */
	resolveNew(id: string | null, relative: string): string | null {
		const parts = relative.split("/").filter(Boolean);
		const name = parts.pop();
		if (!name || name === "." || name === ".." || NOT_A_NAME.test(name)) return null;
		const parent = this.resolve(id, parts.join("/"));
		if (!parent) return null;
		const target = join(parent, name);
		// The name may already be a symbolic link. Writing "to it" writes to
		// where it points, which must be inside the root too (a dangling link
		// points nowhere we can check, so it is refused).
		try {
			if (lstatSync(target).isSymbolicLink()) return this.resolve(id, relative);
		} catch {
			// nothing there yet: a new entry
		}
		return target;
	}

	/**
	 * Root for a terminal's working directory: the enclosing git repository if
	 * there is one, otherwise the directory itself. The shell (i.e. the user)
	 * chose to go there, so it becomes readable.
	 */
	addForCwd(cwd: string): string | null {
		try {
			return this.add(findGitRepo(cwd)?.top ?? cwd);
		} catch {
			return null;
		}
	}

	info(id: string): RootInfo | null {
		const path = this.path(id);
		if (!path) return null;
		return { id, path, name: basename(path) || path, display: tildePath(path), branch: gitBranch(path) };
	}

	/** One directory level, folders first. null if the path is not in the root. */
	async list(id: string | null, relative: string, options: VertermConfig["explorer"]): Promise<TreeEntry[] | null> {
		const dir = this.resolve(id, relative);
		if (!dir) return null;
		const exclude = new Set(options.exclude);
		const entries: TreeEntry[] = [];
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			if (exclude.has(entry.name)) continue;
			if (!options.showHidden && entry.name.startsWith(".")) continue;
			let isDir = entry.isDirectory();
			if (entry.isSymbolicLink()) {
				try {
					isDir = (await stat(join(dir, entry.name))).isDirectory();
				} catch {
					continue; // dangling link
				}
			}
			entries.push({
				name: entry.name,
				path: relative ? `${relative}/${entry.name}` : entry.name,
				dir: isDir,
			});
		}
		return entries.sort((a, b) =>
			a.dir === b.dir ? byName.compare(a.name, b.name) : a.dir ? -1 : 1,
		);
	}
}

/** `path` with the home directory shortened to "~". */
export function tildePath(path: string): string {
	const home = homedir();
	return path === home ? "~" : path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path;
}
