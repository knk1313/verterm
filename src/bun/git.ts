// Read-only git integration: status, diffs, and the branch's pull request.
// Uses the user's `git` (and `gh` for pull requests); both are optional.

import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { GitCommit, GitCommitFile, GitFileStatus, GitHistory, GitRef, GitStatus, PullRequest } from "../shared/config";
import { findGitRepo, gitBranch } from "./git-repo";
import { isInside } from "./roots";
import { runCommand } from "./run";

const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

// The folder may come from an archive with a crafted .git/config, and verTerm
// runs git in the background without the user ever typing a git command. So
// nothing the repository's config names may run: no fsmonitor, no hooks
// (`git status` runs post-index-change), no filter drivers (see
// filterOverrides); external diff and textconv are turned off per command.
const SAFE_CONFIG: [string, string][] = [
	["core.fsmonitor", "false"],
	["core.hooksPath", NULL_DEVICE],
];
const NO_DIFF_PROGRAMS = ["--no-ext-diff", "--no-textconv"];

/** Config given through the environment: it reaches git run by `gh` too. Needs git 2.31+. */
function configEnv(pairs: [string, string][]): Record<string, string> {
	const env: Record<string, string> = { GIT_CONFIG_COUNT: String(pairs.length) };
	pairs.forEach(([key, value], index) => {
		env[`GIT_CONFIG_KEY_${index}`] = key;
		env[`GIT_CONFIG_VALUE_${index}`] = value;
	});
	return env;
}

const GIT_ENV = {
	// Never block on a credential or pager prompt.
	GIT_TERMINAL_PROMPT: "0",
	GIT_PAGER: "cat",
	GH_PROMPT_DISABLED: "1",
	// The background `git status` must not rewrite the index under the user's own git.
	GIT_OPTIONAL_LOCKS: "0",
	// A path is a path: no ":(top)"-style magic that reaches past the root.
	GIT_LITERAL_PATHSPECS: "1",
};

// git gets a longer budget than the default: status in a large repository can be slow.
const run = (command: string[], cwd: string, pairs: [string, string][], timeoutMs = 20_000) =>
	runCommand(command, { cwd, env: { ...GIT_ENV, ...configEnv(pairs) }, timeoutMs });

const FILTER_TTL_MS = 2000;
const filterCache = new Map<string, { at: number; pairs: [string, string][] }>();

/**
 * Empty out every filter driver the repository's config defines (a
 * .gitattributes entry `filter=<name>` makes status and diff run its `clean`
 * command). Reading config with `git config` runs nothing.
 */
async function filterOverrides(cwd: string): Promise<[string, string][]> {
	const cached = filterCache.get(cwd);
	if (cached && Date.now() - cached.at < FILTER_TTL_MS) return cached.pairs;
	const listed = await run(["git", "config", "-z", "--name-only", "--get-regexp", "^filter\\."], cwd, SAFE_CONFIG);
	const pairs: [string, string][] = [];
	for (const key of new Set(listed.stdout.split("\0"))) {
		const match = /^filter\.(.+)\.(clean|smudge|process|required)$/i.exec(key);
		if (match) pairs.push([key, match[2]!.toLowerCase() === "required" ? "false" : ""]);
	}
	filterCache.set(cwd, { at: Date.now(), pairs });
	return pairs;
}

export async function runGit(cwd: string, args: string[]) {
	const pairs = [...SAFE_CONFIG, ...(await filterOverrides(cwd))];
	// -c as well, for a git older than GIT_CONFIG_COUNT.
	const flags = SAFE_CONFIG.flatMap(([key, value]) => ["-c", `${key}=${value}`]);
	return run(["git", "-c", "core.quotepath=off", ...flags, ...args], cwd, pairs);
}

function classify(index: string, worktree: string): GitFileStatus["status"] {
	if (index === "?" || worktree === "?") return "?";
	if (index === "U" || worktree === "U" || (index === "A" && worktree === "A") || (index === "D" && worktree === "D")) {
		return "U";
	}
	const code = worktree !== " " ? worktree : index;
	return code === "A" || code === "D" || code === "R" ? code : "M";
}

/** Changed files under `root` (paths relative to it), from `git status --porcelain`. */
export async function gitStatus(root: string): Promise<GitStatus> {
	if (!findGitRepo(root)) return { repo: false, branch: null, files: [], insertions: 0, deletions: 0 };
	const [status, prefixOut, stat] = await Promise.all([
		runGit(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]),
		runGit(root, ["rev-parse", "--show-prefix"]),
		// " 3 files changed, 12 insertions(+), 4 deletions(-)"; fails (and counts 0) before the first commit.
		runGit(root, ["diff", ...NO_DIFF_PROGRAMS, "--shortstat", "HEAD", "--", "."]),
	]);
	const count = (word: string) => Number(new RegExp(`(\\d+) ${word}`).exec(stat.stdout)?.[1] ?? 0);
	if (!status.ok) return { repo: false, branch: null, files: [], insertions: 0, deletions: 0 };

	// Paths are relative to the repository top; `root` may be a subfolder of it.
	const prefix = prefixOut.stdout.trim();
	const files: GitFileStatus[] = [];
	const records = status.stdout.split("\0");
	for (let index = 0; index < records.length; index++) {
		const record = records[index]!;
		if (record.length < 4) continue;
		const x = record[0]!;
		const y = record[1]!;
		const path = record.slice(3);
		if (x === "R" || x === "C") index++; // next record is the original path
		if (!path.startsWith(prefix)) continue;
		files.push({ path: path.slice(prefix.length), status: classify(x, y), staged: x !== " " && x !== "?" });
	}
	files.sort((a, b) => a.path.localeCompare(b.path));
	return { repo: true, branch: gitBranch(root), files, insertions: count("insertion"), deletions: count("deletion") };
}

/** Unified diff of one file against HEAD (whole file as additions when untracked). */
export async function gitDiff(root: string, path: string): Promise<string> {
	// The file may be deleted (its diff is still wanted), so the path is first
	// checked as written; an untracked one is read from disk below, so there it
	// must also stay inside after following symbolic links.
	const full = resolve(root, path);
	if (full === root || !isInside(root, full)) return "";
	const tracked = await runGit(root, ["ls-files", "--error-unmatch", "--", path]);
	const hasHead = (await runGit(root, ["rev-parse", "--verify", "-q", "HEAD"])).ok;
	if (tracked.ok && hasHead) {
		return (await runGit(root, ["diff", "--no-color", ...NO_DIFF_PROGRAMS, "HEAD", "--", path])).stdout;
	}
	if (tracked.ok) {
		// Repository without commits: compare against the empty tree via the index.
		return (await runGit(root, ["diff", "--no-color", ...NO_DIFF_PROGRAMS, "--cached", "--", path])).stdout;
	}
	const real = await realpath(full).catch(() => null);
	if (real === null || !isInside(root, real)) return "";
	// --no-index exits 1 when the files differ; that is the expected case here.
	return (await runGit(root, ["diff", "--no-color", ...NO_DIFF_PROGRAMS, "--no-index", "--", NULL_DEVICE, path])).stdout;
}

const COMMIT_HASH = /^[0-9a-f]{7,40}$/i;

/** Parse git's `%D` output with `--decorate=full` so local branches containing "/" are never mistaken for remotes. */
export function parseRefs(raw: string): GitRef[] {
	if (!raw.trim()) return [];
	const refs: GitRef[] = [];
	for (const item of raw.split(",")) {
		const token = item.trim();
		if (!token) continue;
		const headArrow = /^HEAD -> (.+)$/.exec(token);
		if (headArrow) {
			refs.push({ name: headArrow[1]!.replace(/^refs\/heads\//, ""), kind: "head" });
			continue;
		}
		if (token === "HEAD") {
			refs.push({ name: "HEAD", kind: "head" });
			continue;
		}
		if (token.startsWith("tag: ")) {
			refs.push({ name: token.slice(5).replace(/^refs\/tags\//, ""), kind: "tag" });
			continue;
		}
		if (token.startsWith("refs/heads/")) {
			refs.push({ name: token.slice("refs/heads/".length), kind: "branch" });
			continue;
		}
		if (token.startsWith("refs/remotes/")) {
			const name = token.slice("refs/remotes/".length);
			// Skip symbolic remote HEAD pointers such as "origin/HEAD".
			if (/^[^/]+\/HEAD$/.test(name)) continue;
			refs.push({ name, kind: "remote" });
			continue;
		}
		if (token.startsWith("refs/tags/")) {
			refs.push({ name: token.slice("refs/tags/".length), kind: "tag" });
			continue;
		}
		if (!/\/HEAD$/.test(token)) refs.push({ name: token, kind: "branch" });
	}
	return refs;
}

/** Commit history across branches, in date order for a commit graph. */
export async function gitLog(root: string, limit = 50, skip = 0): Promise<GitHistory> {
	if (!findGitRepo(root)) return { repo: false, commits: [], hasMore: false };
	const safeLimit = Math.min(200, Math.max(1, Math.floor(limit) || 50));
	const safeSkip = Math.max(0, Math.floor(skip) || 0);
	const result = await runGit(root, [
		"log",
		"--all",
		"--date-order",
		"--decorate=full",
		"--max-count",
		String(safeLimit + 1),
		"--skip",
		String(safeSkip),
		"--format=%H%x1f%h%x1f%P%x1f%s%x1f%an%x1f%ct%x1f%D%x1e",
	]);
	if (!result.ok) return { repo: true, commits: [], hasMore: false };
	const commits: GitCommit[] = [];
	for (const record of result.stdout.split("\x1e")) {
		const trimmed = record.replace(/^\r?\n/, "");
		if (!trimmed) continue;
		const [hash, shortHash, parentsRaw, subject, author, epoch, refsRaw] = trimmed.split("\x1f");
		if (!hash || !shortHash) continue;
		const timestamp = Number(epoch) * 1000;
		commits.push({
			hash,
			shortHash,
			parents: parentsRaw ? parentsRaw.split(" ").filter(Boolean) : [],
			subject: subject ?? "",
			author: author ?? "",
			timestamp: Number.isFinite(timestamp) ? timestamp : 0,
			refs: parseRefs(refsRaw ?? ""),
		});
	}
	const hasMore = commits.length > safeLimit;
	return { repo: true, commits: hasMore ? commits.slice(0, safeLimit) : commits, hasMore };
}

function mapTreeStatus(code: string): GitFileStatus["status"] {
	const letter = code[0] ?? "M";
	if (letter === "A" || letter === "D" || letter === "R" || letter === "U") return letter;
	return "M";
}

/** Files changed by a single commit (handles root commits, merges via first-parent, and renames). */
export async function gitCommitFiles(root: string, commit: string): Promise<GitCommitFile[]> {
	if (!COMMIT_HASH.test(commit) || !findGitRepo(root)) return [];
	const [tree, prefixOut] = await Promise.all([
		runGit(root, ["diff-tree", "--no-commit-id", "--name-status", "-r", "-z", "--root", "-m", "--first-parent", "-M", commit]),
		runGit(root, ["rev-parse", "--show-prefix"]),
	]);
	if (!tree.ok) return [];
	const prefix = prefixOut.stdout.trim();
	const tokens = tree.stdout.split("\0");
	const files: GitCommitFile[] = [];
	for (let index = 0; index < tokens.length; index++) {
		const code = tokens[index];
		if (!code) continue;
		const status = mapTreeStatus(code);
		if (code[0] === "R" || code[0] === "C") {
			const oldPath = tokens[++index];
			const newPath = tokens[++index];
			if (!newPath || !newPath.startsWith(prefix)) continue;
			files.push({
				path: newPath.slice(prefix.length),
				status,
				...(oldPath && oldPath.startsWith(prefix) ? { oldPath: oldPath.slice(prefix.length) } : {}),
			});
		} else {
			const path = tokens[++index];
			if (!path || !path.startsWith(prefix)) continue;
			files.push({ path: path.slice(prefix.length), status });
		}
	}
	files.sort((a, b) => a.path.localeCompare(b.path));
	return files;
}

/** Unified diff of one file as changed by a specific commit (first-parent diff for merges). */
export async function gitCommitDiff(root: string, commit: string, path: string): Promise<string> {
	if (!COMMIT_HASH.test(commit) || !findGitRepo(root)) return "";
	const full = resolve(root, path);
	if (full === root || !isInside(root, full)) return "";
	return (await runGit(root, ["show", "--format=", "--no-color", "-m", "--first-parent", ...NO_DIFF_PROGRAMS, commit, "--", path])).stdout;
}

const PR_TTL_MS = 60_000;
const prCache = new Map<string, { at: number; pr: PullRequest | null }>();

/** Pull request of the current branch via the GitHub CLI; null if none or `gh` is unavailable. */
export async function pullRequest(root: string): Promise<PullRequest | null> {
	const branch = gitBranch(root);
	if (!branch || !Bun.which("gh")) return null;
	const key = `${root}\0${branch}`;
	const cached = prCache.get(key);
	if (cached && Date.now() - cached.at < PR_TTL_MS) return cached.pr;

	let pr: PullRequest | null = null;
	// gh runs git itself: the safe config reaches it through the environment.
	const result = await run(["gh", "pr", "view", "--json", "number,state,url,title,isDraft"], root, SAFE_CONFIG, 10_000);
	if (result.ok) {
		try {
			const data = JSON.parse(result.stdout) as Omit<PullRequest, "draft"> & { isDraft: boolean };
			pr = { number: data.number, state: data.state, url: data.url, title: data.title, draft: data.isDraft };
		} catch {
			pr = null;
		}
	}
	prCache.set(key, { at: Date.now(), pr });
	return pr;
}
