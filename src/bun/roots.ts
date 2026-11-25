// The folders the view is allowed to read, addressed by a short id.
// The first is the launch workspace; more are added by the native folder
// dialog, by a terminal's working directory (the workspace follows `cd`) and
// by restoring a session. Every file request is resolved against one of them.

import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { GreenConfig, RootInfo, TreeEntry } from "../shared/config";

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
		const inside = real === root || real.startsWith(root.endsWith(sep) ? root : root + sep);
		return inside ? real : null;
	}

	/**
	 * Resolve a path that may not exist yet (new file, rename target): its
	 * parent must exist inside the root and the last segment must be a plain name.
	 */
	resolveNew(id: string | null, relative: string): string | null {
		const parts = relative.split("/").filter(Boolean);
		const name = parts.pop();
		if (!name || name === "." || name === ".." || /[\\/\0]/.test(name)) return null;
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
	async list(id: string | null, relative: string, options: GreenConfig["explorer"]): Promise<TreeEntry[] | null> {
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
			a.dir === b.dir ? a.name.localeCompare(b.name, undefined, { numeric: true }) : a.dir ? -1 : 1,
		);
	}
}

/** Nearest enclosing repository of `dir`: its top folder and its git directory. */
export function findGitRepo(dir: string): { top: string; gitDir: string } | null {
	try {
		for (let current = dir; ; current = dirname(current)) {
			const git = join(current, ".git");
			if (existsSync(git)) {
				if (!statSync(git).isFile()) return { top: current, gitDir: git };
				// Worktree / submodule: ".git" is a file containing "gitdir: <path>".
				const pointer = readFileSync(git, "utf8").match(/^gitdir:\s*(.+)$/m)?.[1];
				return pointer ? { top: current, gitDir: resolve(current, pointer.trim()) } : null;
			}
			if (dirname(current) === current) return null;
		}
	} catch {
		return null;
	}
}

/** Branch name read from HEAD (no git process needed); short hash when detached. */
export function gitBranch(dir: string): string | null {
	const repo = findGitRepo(dir);
	if (!repo) return null;
	try {
		const head = readFileSync(join(repo.gitDir, "HEAD"), "utf8").trim();
		return head.match(/^ref:\s*refs\/heads\/(.+)$/)?.[1] ?? head.slice(0, 7);
	} catch {
		return null;
	}
}

/** `path` with the home directory shortened to "~". */
export function tildePath(path: string): string {
	const home = homedir();
	return path === home ? "~" : path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path;
}
