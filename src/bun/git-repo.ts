// Find a folder's git repository and branch by reading `.git` directly (no git process).

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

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
