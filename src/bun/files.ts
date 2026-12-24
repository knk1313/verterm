// File listing, full-text search and write operations inside a root.

import { lstat, mkdir, readdir, readFile, realpath, rename, stat, utimes, writeFile as fsWriteFile } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import type { FsOperation, VertermConfig, SearchMatch, SearchResult } from "../shared/config";
import { runGit } from "./git";
import { findGitRepo } from "./git-repo";
import { isInside, type RootRegistry } from "./roots";

const MAX_FILES = 50_000;
const LIST_TTL_MS = 3000;
const MAX_SEARCH_FILE_BYTES = 1_000_000;
const MAX_MATCHES = 2000;
const MAX_MATCHES_PER_FILE = 100;
const PREVIEW_CHARS = 240;

/** Sorts paths as localeCompare does. */
const byPath = new Intl.Collator();

/** `partial`: not every file is listed (the walk or the count limit stopped it). */
const listCache = new Map<string, { at: number; files: string[]; partial: boolean }>();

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
async function walk(root: string, exclude: Set<string>, showHidden: boolean): Promise<{ files: string[]; partial: boolean }> {
	const files: string[] = [];
	const queue: [string, number][] = [["", 0]];
	let tooDeep = false;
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
				if (hidden || HEAVY_DIRS.has(entry.name)) continue;
				if (depth < WALK_MAX_DEPTH) queue.push([path, depth + 1]);
				else tooDeep = true;
			} else if (entry.isFile() && (showHidden || !hidden)) {
				files.push(path);
			}
		}
	}
	return { files, partial: tooDeep || queue.length > 0 || files.length >= MAX_FILES };
}

/**
 * Every file under the root, as root-relative paths. Inside a git repository
 * this is tracked + untracked-but-not-ignored files, so .gitignore is honoured.
 */
export async function listFiles(root: string, options: VertermConfig["explorer"]): Promise<string[]> {
	return (await listing(root, options)).files;
}

async function listing(root: string, options: VertermConfig["explorer"]): Promise<{ files: string[]; partial: boolean }> {
	const cached = listCache.get(root);
	if (cached && Date.now() - cached.at < LIST_TTL_MS) return cached;

	let found: { files: string[]; partial: boolean } | null = null;
	if (findGitRepo(root)) {
		const listed = await runGit(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
		if (listed.ok) {
			const exclude = new Set(options.exclude);
			const files = listed.stdout.split("\0").filter((path) => path && !path.split("/").some((part) => exclude.has(part)));
			found = { files: files.slice(0, MAX_FILES), partial: files.length > MAX_FILES };
		}
	}
	found ??= await walk(root, new Set(options.exclude), options.showHidden);
	// One collator for the whole sort (up to MAX_FILES paths, on the process that carries the terminals' output).
	found.files.sort(byPath.compare);
	const entry = { at: Date.now(), ...found };
	listCache.set(root, entry);
	return entry;
}

export interface SearchOptions {
	query: string;
	caseSensitive: boolean;
	regex: boolean;
}

function buildPattern({ query, caseSensitive, regex }: SearchOptions): RegExp {
	const source = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(source, caseSensitive ? "g" : "gi");
}

/**
 * The matches of `pattern` in a file's text, line by line. It uses nothing
 * but its arguments: its source is also run in a worker (see regexMatcher).
 */
function matchesIn(text: string, pattern: RegExp, maxMatches: number, previewChars: number): SearchMatch[] {
	const matches: SearchMatch[] = [];
	const lines = text.split("\n");
	for (let index = 0; index < lines.length && matches.length < maxMatches; index++) {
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
				text: line.slice(start, start + previewChars),
				textColumn: found.index - start,
			});
			if (matches.length >= maxMatches) break;
		}
	}
	return matches;
}

/** A file was made in `root` by other means than applyFsOperation: list it anew (quick open and search read the list). */
export function forgetListing(root: string) {
	listCache.delete(root);
}

/** A regular expression that did not finish in time (see regexMatcher). */
export class SearchTooSlow extends Error {}

/** How long a worker may take over one batch of files before the search is given up. */
const REGEX_BATCH_MS = 3000;

/**
 * Matching with the user's regular expression, off the main thread. A pattern
 * such as `(a+)+$` can take minutes on one line, and JavaScript cannot stop a
 * match once begun: on this thread it held up every terminal's input and
 * output for as long. In a worker it only holds up the search, and the worker
 * is ended when a batch takes too long.
 */
function regexMatcher(pattern: RegExp) {
	const code = `const matchesIn = ${matchesIn.toString()};
self.onmessage = (event) => {
	const { texts, source, flags, maxMatches, previewChars } = event.data;
	const pattern = new RegExp(source, flags);
	self.postMessage(texts.map((text) => (text === null ? [] : matchesIn(text, pattern, maxMatches, previewChars))));
};`;
	const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
	const worker = new Worker(url);
	/** Ends the match in progress, if any, with no matches (the search was closed under it). */
	let abandon = () => {};
	let closed = false;
	const close = () => {
		closed = true;
		worker.terminate();
		URL.revokeObjectURL(url);
		abandon();
	};
	return {
		/** The matches in each text (none for null), in order. Rejects with SearchTooSlow, and the matcher is then closed. */
		match(texts: (string | null)[]): Promise<SearchMatch[][]> {
			// Closed already (the next search began while the files were read): an ended worker would never answer.
			if (closed) return Promise.resolve(texts.map(() => []));
			return new Promise((resolve, reject) => {
				abandon = () => {
					clearTimeout(timer);
					resolve(texts.map(() => []));
				};
				const timer = setTimeout(() => {
					abandon = () => {};
					close();
					reject(new SearchTooSlow("正規表現の照合に時間がかかりすぎるため、検索を止めました。パターンを見直してください。"));
				}, REGEX_BATCH_MS);
				worker.onmessage = (event: MessageEvent<SearchMatch[][]>) => {
					clearTimeout(timer);
					abandon = () => {};
					resolve(event.data);
				};
				worker.onerror = (event) => {
					clearTimeout(timer);
					abandon = () => {};
					close();
					reject(new Error(event.message || "search worker failed"));
				};
				worker.postMessage({ texts, source: pattern.source, flags: pattern.flags, maxMatches: MAX_MATCHES_PER_FILE, previewChars: PREVIEW_CHARS });
			});
		},
		close,
	};
}

/** The latest search per root: typing a new query abandons the one before it. */
const searchRuns = new Map<string, number>();
/** ...and the worker matching for it, ended at once when the next search starts (not left running to its time limit). */
const searchMatchers = new Map<string, { close(): void }>();

/** Search file contents under the root. Binary and very large files are skipped. */
export async function searchFiles(
	root: string,
	options: SearchOptions,
	explorer: VertermConfig["explorer"],
): Promise<SearchResult> {
	const pattern = buildPattern(options);
	const run = (searchRuns.get(root) ?? 0) + 1;
	searchRuns.set(root, run);
	const { files: paths, partial } = await listing(root, explorer);
	// Outside a repository the walk may have stopped early: say so, as for the match limit.
	const result: SearchResult = { files: [], matchCount: 0, truncated: partial };

	/** A file's text, or null for one not searched (a link out of the folder, too large, binary). */
	const read = async (path: string): Promise<string | null> => {
		// A tracked symbolic link may point outside the folder: do not read through it.
		const real = await realpath(join(root, path)).catch(() => null);
		if (real === null || !isInside(root, real)) return null;
		const file = Bun.file(real);
		if (file.size > MAX_SEARCH_FILE_BYTES) return null;
		const bytes = new Uint8Array(await file.arrayBuffer());
		if (bytes.subarray(0, 8192).includes(0)) return null; // binary
		return new TextDecoder().decode(bytes);
	};
	const plain = (text: string | null): SearchMatch[] => {
		if (text === null) return [];
		const own = new RegExp(pattern);
		// Plain text cannot match a line without matching the whole file, so most
		// files are dropped without splitting them into lines. (A regular
		// expression can: "^" and lookbehinds see the text around a line.)
		return own.test(text) ? matchesIn(text, own, MAX_MATCHES_PER_FILE, PREVIEW_CHARS) : [];
	};
	// Plain text is escaped into a pattern that cannot backtrack: matched here. The user's own pattern: in a worker.
	// Superseded while the files were being listed: leave the newer search (and its worker) alone.
	if (searchRuns.get(root) !== run) return result;
	searchMatchers.get(root)?.close();
	const matcher = options.regex ? regexMatcher(pattern) : null;
	if (matcher) searchMatchers.set(root, matcher);
	else searchMatchers.delete(root);

	const BATCH = 24;
	try {
		for (let offset = 0; offset < paths.length; offset += BATCH) {
			// The view drops the answer of a superseded search anyway.
			if (searchRuns.get(root) !== run) return result;
			const batch = paths.slice(offset, offset + BATCH);
			const texts = await Promise.all(batch.map((path) => read(path).catch(() => null)));
			const found = matcher ? await matcher.match(texts) : texts.map(plain);
			for (const [index, matches] of found.entries()) {
				if (matches.length === 0) continue;
				result.files.push({ path: batch[index]!, matches });
				result.matchCount += matches.length;
			}
			if (result.matchCount >= MAX_MATCHES) {
				result.truncated = true;
				break;
			}
		}
	} finally {
		matcher?.close();
		if (matcher && searchMatchers.get(root) === matcher) searchMatchers.delete(root);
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

/**
 * A rename that only changes letter case ("readme.md" -> "README.md") on a
 * case-insensitive file system (macOS, Windows by default): the target
 * "exists" because it is the source itself.
 */
async function sameEntryOtherCase(source: string, target: string): Promise<boolean> {
	if (source.toLowerCase() !== target.toLowerCase()) return false;
	try {
		const [a, b] = await Promise.all([lstat(source), lstat(target)]);
		return a.dev === b.dev && a.ino === b.ino;
	} catch {
		return false;
	}
}

/** What the system's error codes mean to the user, and what they can do about it. */
const FS_ERRORS: Record<string, string> = {
	EACCES: "アクセスする権限がありません。ファイルやフォルダーの権限を確かめてください",
	EPERM: "この操作は許可されていません。ファイルやフォルダーの権限やロックを確かめてください",
	EROFS: "読み取り専用の場所には書き込めません",
	ENOSPC: "ディスクの空きが足りません",
	EDQUOT: "ディスクの割り当てを超えています",
	ENOENT: "対象が見つかりません。ほかのアプリで移動・削除された可能性があります",
	ENOTDIR: "途中のパスがフォルダーではありません",
	EISDIR: "フォルダーには書き込めません",
	ENAMETOOLONG: "名前が長すぎます",
	EBUSY: "ほかのアプリが使用中です。閉じてからやり直してください",
	ENOTEMPTY: "移動先に同じ名前の空でないフォルダーがあります",
	EXDEV: "別のディスクへは移動できません",
	EMFILE: "開いているファイルが多すぎます。しばらくしてからやり直してください",
};

/**
 * A file system error as a message for the user: the meaning of the system's
 * code (kept in parentheses for a bug report), or the message as it is.
 */
export function fsErrorMessage(error: unknown): string {
	const code = (error as NodeJS.ErrnoException | null)?.code;
	const known = typeof code === "string" ? FS_ERRORS[code] : undefined;
	if (known) return `${known}（${code}）`;
	return error instanceof Error ? error.message : String(error);
}

/** A request body that is a file operation the server knows (anything else: null). */
export function readFsOperation(body: unknown): FsOperation | null {
	if (body === null || typeof body !== "object") return null;
	const { op, path, to } = body as Record<string, unknown>;
	if (typeof path !== "string") return null;
	if (op === "move") return typeof to === "string" ? { op, path, to } : null;
	if (op === "create-file" || op === "create-dir" || op === "trash" || op === "reveal") return { op, path };
	return null;
}

/**
 * Write a file. With `expectedMtimeMs`, refuses if the file changed on disk
 * since it was read, or is gone: renamed, moved or deleted, a save must not
 * quietly bring it back under the old name (the editor asks first).
 */
export async function writeFile(
	target: string,
	body: ArrayBuffer,
	expectedMtimeMs: number | null,
): Promise<{ ok: true; mtimeMs: number } | { ok: false; reason: "conflict" | "missing" }> {
	if (expectedMtimeMs !== null) {
		if (!(await exists(target))) return { ok: false, reason: "missing" };
		const current = (await stat(target)).mtimeMs;
		if (Math.abs(current - expectedMtimeMs) > 1) return { ok: false, reason: "conflict" };
	}
	await overwrite(target, body);
	return { ok: true, mtimeMs: (await stat(target)).mtimeMs };
}

/**
 * Write over a file in place (its links, permissions and tags stay). The write
 * empties the file first, so one that fails part-way (a full disk) left the
 * beginning of the new text where the user's file was: what was there is then
 * put back, with its time, so that saving again is not taken for a conflict.
 */
async function overwrite(target: string, body: ArrayBuffer) {
	const info = await stat(target).catch(() => null);
	const before = info?.isFile() ? await readFile(target).catch(() => null) : null;
	try {
		await Bun.write(target, body);
	} catch (error) {
		const now = await stat(target).catch(() => null);
		const touched = now !== null && info !== null && (now.size !== info.size || now.mtimeMs !== info.mtimeMs);
		if (before && info && touched) {
			// Its old size was there a moment ago, so there is room for it again.
			await fsWriteFile(target, before)
				.then(() => utimes(target, info.atime, info.mtimeMs / 1000))
				.catch((failed: unknown) => console.error("[verterm] could not put a file back after a failed save:", failed));
		}
		throw error;
	}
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
		else {
			// "wx": never empties a file that appeared since the check above.
			await fsWriteFile(target, "", { flag: "wx" }).catch((error: unknown) => {
				if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("同じ名前の項目がすでにあります");
				throw error;
			});
		}
		listCache.delete(root);
		return;
	}

	// Trash and move act on a symbolic link itself, not on what it points to.
	const source = operation.op === "reveal" ? roots.resolve(rootId, operation.path) : roots.resolveEntry(rootId, operation.path);
	if (!source || source === root) throw new Error("対象が見つかりません");

	switch (operation.op) {
		case "reveal":
			host.revealInFolder(source);
			return;
		case "trash": {
			host.moveToTrash(source);
			// The native call may fail without a word (no permission, a volume without a Trash):
			// what tells is whether the entry is still there.
			const left = await lstat(source).then(
				() => true,
				() => false,
			);
			if (left) throw new Error("ゴミ箱に移動できませんでした。権限や、ゴミ箱のない場所（ネットワークのドライブなど）でないかを確かめてください");
			break;
		}
		case "move": {
			const target = roots.resolveNew(rootId, operation.to);
			if (!target) throw new Error("その場所には移動できません");
			if (target === source) return;
			if (target.startsWith(source + sep)) throw new Error("フォルダーを自分自身の中には移動できません");
			if (!(await sameEntryOtherCase(source, target)) && (await exists(target))) {
				throw new Error("同じ名前の項目がすでにあります");
			}
			await mkdir(dirname(target), { recursive: true });
			await rename(source, target);
			break;
		}
	}
	listCache.delete(root);
}
