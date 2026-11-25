// File listing, full-text search and write operations inside a root.

import { mkdir, realpath, rename, stat } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import type { FsOperation, GreenConfig, SearchMatch, SearchResult } from "../shared/config";
import { runGit } from "./git";
import { findGitRepo, type RootRegistry } from "./roots";

const MAX_FILES = 50_000;
const LIST_TTL_MS = 3000;
const MAX_SEARCH_FILE_BYTES = 1_000_000;
const MAX_MATCHES = 2000;
const MAX_MATCHES_PER_FILE = 100;
const PREVIEW_CHARS = 240;

const listCache = new Map<string, { at: number; files: string[] }>();

/** Folders that are huge and never what you are looking for, outside a git repository. */
const HEAVY_DIRS = new Set(["node_modules", "Library", "Applications", "AppData", "venv", "__pycache__", "target", "build", "dist"]);
const WALK_BUDGET_MS = 1500;
const WALK_MAX_DEPTH = 8;

/**
 * List files without git's help (the folder is not a repository, e.g. the
 * home directory). Breadth-first, so nearby files come first; hidden and
 * heavyweight folders are not entered, and the walk stops after a time budget
 * rather than crawling a whole disk.
 */
async function walk(root: string, exclude: Set<string>, showHidden: boolean): Promise<string[]> {
	const { readdir } = await import("node:fs/promises");
	const files: string[] = [];
	const queue: [string, number][] = [["", 0]];
	const deadline = Date.now() + WALK_BUDGET_MS;
	while (queue.length > 0 && files.length < MAX_FILES && Date.now() < deadline) {
		const [relative, depth] = queue.shift()!;
		let entries: import("node:fs").Dirent[];
		try {
			entries = await readdir(join(root, relative), { withFileTypes: true });
		} catch {
			continue; // unreadable directory
		}
		for (const entry of entries) {
			if (exclude.has(entry.name)) continue;
			const hidden = entry.name.startsWith(".");
			const path = relative ? `${relative}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				if (!hidden && !HEAVY_DIRS.has(entry.name) && depth < WALK_MAX_DEPTH) queue.push([path, depth + 1]);
			} else if (entry.isFile() && (showHidden || !hidden)) {
				files.push(path);
			}
		}
	}
	return files;
}

/**
 * Every file under the root, as root-relative paths. Inside a git repository
 * this is tracked + untracked-but-not-ignored files, so .gitignore is honoured.
 */
export async function listFiles(root: string, options: GreenConfig["explorer"]): Promise<string[]> {
	const cached = listCache.get(root);
	if (cached && Date.now() - cached.at < LIST_TTL_MS) return cached.files;

	let files: string[] | null = null;
	if (findGitRepo(root)) {
		const listed = await runGit(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
		if (listed.ok) {
			const exclude = new Set(options.exclude);
			files = listed.stdout
				.split("\0")
				.filter((path) => path && !path.split("/").some((part) => exclude.has(part)))
				.slice(0, MAX_FILES);
		}
	}
	files ??= await walk(root, new Set(options.exclude), options.showHidden);
	files.sort((a, b) => a.localeCompare(b));
	listCache.set(root, { at: Date.now(), files });
	return files;
}

export interface SearchOptions {
	query: string;
	caseSensitive: boolean;
	regex: boolean;
}

export function buildPattern({ query, caseSensitive, regex }: SearchOptions): RegExp {
	const source = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(source, caseSensitive ? "g" : "gi");
}

function matchesIn(text: string, pattern: RegExp): SearchMatch[] {
	const matches: SearchMatch[] = [];
	const lines = text.split("\n");
	for (let index = 0; index < lines.length && matches.length < MAX_MATCHES_PER_FILE; index++) {
		const line = lines[index]!.replace(/\r$/, "");
		pattern.lastIndex = 0;
		for (let found = pattern.exec(line); found; found = pattern.exec(line)) {
			if (found[0].length === 0) {
				pattern.lastIndex++; // empty match (e.g. "a*"): move on
				continue;
			}
			// Keep the preview short on minified one-line files.
			const start = Math.max(0, found.index - 60);
			matches.push({
				line: index + 1,
				column: found.index,
				length: found[0].length,
				text: line.slice(start, start + PREVIEW_CHARS),
				textColumn: found.index - start,
			});
			if (matches.length >= MAX_MATCHES_PER_FILE) break;
		}
	}
	return matches;
}

/** Search file contents under the root. Binary and very large files are skipped. */
export async function searchFiles(
	root: string,
	options: SearchOptions,
	explorer: GreenConfig["explorer"],
): Promise<SearchResult> {
	const pattern = buildPattern(options);
	const paths = await listFiles(root, explorer);
	const result: SearchResult = { files: [], matchCount: 0, truncated: false };

	const scan = async (path: string) => {
		// A tracked symbolic link may point outside the folder: do not read through it.
		const real = await realpath(join(root, path)).catch(() => null);
		if (real === null || !(real === root || real.startsWith(root.endsWith(sep) ? root : root + sep))) return null;
		const file = Bun.file(real);
		if (file.size > MAX_SEARCH_FILE_BYTES) return null;
		const bytes = new Uint8Array(await file.arrayBuffer());
		if (bytes.subarray(0, 8192).includes(0)) return null; // binary
		const matches = matchesIn(new TextDecoder().decode(bytes), new RegExp(pattern));
		return matches.length > 0 ? { path, matches } : null;
	};

	const BATCH = 24;
	for (let offset = 0; offset < paths.length; offset += BATCH) {
		const batch = await Promise.all(paths.slice(offset, offset + BATCH).map((path) => scan(path).catch(() => null)));
		for (const found of batch) {
			if (!found) continue;
			result.files.push(found);
			result.matchCount += found.matches.length;
		}
		if (result.matchCount >= MAX_MATCHES) {
			result.truncated = true;
			break;
		}
	}
	return result;
}

export interface FsHost {
	moveToTrash(path: string): void;
	revealInFolder(path: string): void;
}

async function exists(path: string) {
	return stat(path).then(
		() => true,
		() => false,
	);
}

/** Write a file. With `expectedMtimeMs`, refuses if the file changed on disk since it was read. */
export async function writeFile(
	target: string,
	body: ArrayBuffer,
	expectedMtimeMs: number | null,
): Promise<{ ok: true; mtimeMs: number } | { ok: false; reason: "conflict" }> {
	if (expectedMtimeMs !== null && (await exists(target))) {
		const current = (await stat(target)).mtimeMs;
		if (Math.abs(current - expectedMtimeMs) > 1) return { ok: false, reason: "conflict" };
	}
	await Bun.write(target, body);
	return { ok: true, mtimeMs: (await stat(target)).mtimeMs };
}

/** Create, move, trash or reveal an entry. Throws an Error with a user-facing message. */
export async function applyFsOperation(
	roots: RootRegistry,
	rootId: string | null,
	operation: FsOperation,
	host: FsHost,
): Promise<void> {
	const root = roots.path(rootId);
	if (!root) throw new Error("unknown root");

	if (operation.op === "create-file" || operation.op === "create-dir") {
		const target = roots.resolveNew(rootId, operation.path);
		if (!target) throw new Error("その場所には作成できません");
		if (await exists(target)) throw new Error("同じ名前の項目がすでにあります");
		if (operation.op === "create-dir") await mkdir(target);
		else await Bun.write(target, "");
		listCache.delete(root);
		return;
	}

	const source = roots.resolve(rootId, operation.path);
	if (!source || source === root) throw new Error("対象が見つかりません");

	switch (operation.op) {
		case "reveal":
			host.revealInFolder(source);
			return;
		case "trash":
			host.moveToTrash(source);
			break;
		case "move": {
			const target = roots.resolveNew(rootId, operation.to);
			if (!target) throw new Error("その場所には移動できません");
			if (target === source) return;
			if (target.startsWith(source + sep)) throw new Error("フォルダーを自分自身の中には移動できません");
			if (await exists(target)) throw new Error("同じ名前の項目がすでにあります");
			await mkdir(dirname(target), { recursive: true });
			await rename(source, target);
			break;
		}
	}
	listCache.delete(root);
}
