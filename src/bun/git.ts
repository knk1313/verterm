// Read-only git integration: status, diffs, and the branch's pull request.
// Uses the user's `git` (and `gh` for pull requests); both are optional.

import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { type GitCommit, type GitCommitFile, type GitFileStatus, type GitHistory, type GitIssue, type GitStatus, type GitWorktree, type GitWorktreeInfo, parseGitRefs, type PullRequest } from "../shared/config";
import { findGitRepo, gitBranch } from "./git-repo";
import { isInside } from "./roots";
import { runCommand } from "./run";

/** Sorts paths as localeCompare does; one collator, where localeCompare sets one up for every comparison. */
const byPath = new Intl.Collator();

const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

// The folder may come from an archive with a crafted .git/config, and verTerm
// runs git in the background without the user ever typing a git command. So
// nothing the repository's config names may run: no fsmonitor, no hooks
// (`git status` runs post-index-change), no filter drivers (see
// filterOverrides), no signature checker (`log.showSignature` makes log and
// show run `gpg.program`); external diff and textconv are turned off per command.
const SAFE_CONFIG: [string, string][] = [
	["core.fsmonitor", "false"],
	["core.hooksPath", NULL_DEVICE],
	["log.showSignature", "false"],
	["diff.ignoreSubmodules", "dirty"],
];
const NO_DIFF_PROGRAMS = ["--no-ext-diff", "--no-textconv"];
// A submodule has a config of its own, which filterOverrides does not read:
// looking for changes inside one would run the filter drivers it names. So a
// submodule counts as changed only when its checked-out commit differs (git
// compares the commits and never looks into its files). On the command line as
// well: a `submodule.<name>.ignore` in the repository would override the config.
const NO_SUBMODULE_FILES = "--ignore-submodules=dirty";
// On the command line as well as in SAFE_CONFIG, for log and show.
const NO_SIGNATURES = "--no-show-signature";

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
const run = (command: string[], cwd: string, pairs: [string, string][], timeoutMs = 20_000, maxBytes?: number) =>
	runCommand(command, { cwd, env: { ...GIT_ENV, ...configEnv(pairs) }, timeoutMs, maxBytes });

/**
 * Most of a diff that is read. The view draws 20,000 rows at most (MAX_DIFF_ROWS in
 * src/mainview/viewers/diff.ts), but the whole diff used to be read, sent and parsed first, and
 * again every few seconds while its tab was in front: the diff of a large untracked file (a log,
 * a data file) is the file itself.
 */
const MAX_DIFF_BYTES = 8 * 1024 * 1024;

/** A diff command's output; cut short, it says so in a line the view shows (a "\\" line, as git's own notes are). */
const diffText = (result: Awaited<ReturnType<typeof runCommand>>) =>
	result.truncated ? `${result.stdout}\n\\ 差分が大きいため、ここで打ち切りました（先頭の ${MAX_DIFF_BYTES / (1024 * 1024)} MB まで）\n` : result.stdout;

const FILTER_TTL_MS = 2000;
const filterCache = new Map<string, { at: number; pairs: Promise<[string, string][]> }>();

/**
 * Empty out every filter driver the repository's config defines (a
 * .gitattributes entry `filter=<name>` makes status and diff run its `clean`
 * command). Reading config with `git config` runs nothing.
 */
async function filterOverrides(cwd: string): Promise<[string, string][]> {
	const cached = filterCache.get(cwd);
	if (cached && Date.now() - cached.at < FILTER_TTL_MS) return cached.pairs;
	// The answer on its way is kept, not only the answer: the git commands of one round (four for
	// a status) start together, and each used to ask for itself before any had an answer to share.
	const pairs = (async () => {
		const listed = await run(["git", "config", "-z", "--name-only", "--get-regexp", "^filter\\."], cwd, SAFE_CONFIG);
		const found: [string, string][] = [];
		for (const key of new Set(listed.stdout.split("\0"))) {
			const match = /^filter\.(.+)\.(clean|smudge|process|required)$/i.exec(key);
			if (match) found.push([key, match[2]!.toLowerCase() === "required" ? "false" : ""]);
		}
		return found;
	})();
	filterCache.set(cwd, { at: Date.now(), pairs });
	return pairs;
}

export async function runGit(cwd: string, args: string[], maxBytes?: number) {
	const pairs = [...SAFE_CONFIG, ...(await filterOverrides(cwd))];
	// -c as well, for a git older than GIT_CONFIG_COUNT.
	const flags = SAFE_CONFIG.flatMap(([key, value]) => ["-c", `${key}=${value}`]);
	return run(["git", "--literal-pathspecs", "-c", "core.quotepath=off", ...flags, ...args], cwd, pairs, undefined, maxBytes);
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
	if (!findGitRepo(root)) return { repo: false, branch: null, refs: null, files: [], insertions: 0, deletions: 0 };
	const [status, prefixOut, stat, refsOut] = await Promise.all([
		runGit(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", NO_SUBMODULE_FILES]),
		runGit(root, ["rev-parse", "--show-prefix"]),
		// " 3 files changed, 12 insertions(+), 4 deletions(-)"; fails (and counts 0) before the first commit.
		runGit(root, ["diff", ...NO_DIFF_PROGRAMS, NO_SUBMODULE_FILES, "--shortstat", "HEAD", "--", "."]),
		// Fails before the first commit (nothing to point at).
		runGit(root, ["show-ref", "--head"]),
	]);
	const count = (word: string) => Number(new RegExp(`(\\d+) ${word}`).exec(stat.stdout)?.[1] ?? 0);
	if (!status.ok) return { repo: false, branch: null, refs: null, files: [], insertions: 0, deletions: 0 };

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
		// The next record is the original path: of a rename or copy in the index, or
		// (after `git add -N`) in the working tree, where the code is in the second column.
		if (x === "R" || x === "C" || y === "R" || y === "C") index++;
		if (!path.startsWith(prefix)) continue;
		files.push({ path: path.slice(prefix.length), status: classify(x, y), staged: x !== " " && x !== "?" });
	}
	files.sort((a, b) => byPath.compare(a.path, b.path));
	// Only the refs the Graph names (gitLog): the stash and the like move without changing it.
	const named = refsOut.stdout.split("\n").filter((line) => / (HEAD|refs\/(heads|remotes|tags)\/.+)$/.test(line));
	const refs = refsOut.ok ? Bun.hash(named.join("\n")).toString(36) : null;
	return { repo: true, branch: gitBranch(root), refs, files, insertions: count("insertion"), deletions: count("deletion") };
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
	const againstHead = async () => diffText(await runGit(root, ["diff", "--no-color", ...NO_DIFF_PROGRAMS, NO_SUBMODULE_FILES, "HEAD", "--", path], MAX_DIFF_BYTES));
	if (tracked.ok && hasHead) return againstHead();
	if (tracked.ok) {
		// Repository without commits: compare against the empty tree via the index.
		return diffText(await runGit(root, ["diff", "--no-color", ...NO_DIFF_PROGRAMS, NO_SUBMODULE_FILES, "--cached", "--", path], MAX_DIFF_BYTES));
	}
	const real = await realpath(full).catch(() => null);
	// Taken out of the index and off the disk (`git rm`): only HEAD still has it, and the diff is its removal.
	if (real === null) return hasHead ? againstHead() : "";
	if (!isInside(root, real)) return "";
	// --no-index exits 1 when the files differ; that is the expected case here.
	return diffText(await runGit(root, ["diff", "--no-color", ...NO_DIFF_PROGRAMS, "--no-index", "--", NULL_DEVICE, path], MAX_DIFF_BYTES));
}

const COMMIT_HASH = /^[0-9a-f]{7,40}$/i;

/** Re-exported from shared/config so tests and callers share one parser. */
export const parseRefs = parseGitRefs;

/** Commit history across branches, tags, remotes and HEAD, in date order for a commit graph. */
export async function gitLog(root: string, limit = 50, skip = 0): Promise<GitHistory> {
	if (!findGitRepo(root)) return { repo: false, commits: [], hasMore: false };
	const safeLimit = Math.min(200, Math.max(1, Math.floor(limit) || 50));
	const safeSkip = Math.max(0, Math.floor(skip) || 0);
	const result = await runGit(root, [
		"log",
		NO_SIGNATURES,
		"--branches",
		"--tags",
		"--remotes",
		"HEAD",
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
	files.sort((a, b) => byPath.compare(a.path, b.path));
	return files;
}

/** Unified diff of one file as changed by a specific commit (first-parent diff for merges). */
export async function gitCommitDiff(root: string, commit: string, path: string): Promise<string> {
	if (!COMMIT_HASH.test(commit) || !findGitRepo(root)) return "";
	const full = resolve(root, path);
	if (full === root || !isInside(root, full)) return "";
	return diffText(await runGit(root, ["show", NO_SIGNATURES, "--format=", "--no-color", "-m", "--first-parent", ...NO_DIFF_PROGRAMS, commit, "--", path], MAX_DIFF_BYTES));
}

const PR_TTL_MS = 60_000;
const prCache = new Map<string, { at: number; pr: PullRequest | null }>();

/** Pull request of the current branch via the GitHub CLI; null if none or `gh` is unavailable. */
export async function pullRequest(root: string): Promise<PullRequest | null> {
	const branch = gitBranch(root);
	if (!branch || !Bun.which("gh", { PATH: process.env.PATH })) return null;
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

/** The main worktree's folder and the local branches; null outside a repository. */
export async function gitWorktreeInfo(root: string): Promise<GitWorktreeInfo | null> {
	if (!findGitRepo(root)) return null;
	const [list, refs] = await Promise.all([
		runGit(root, ["worktree", "list", "--porcelain"]),
		runGit(root, ["for-each-ref", "--format=%(refname)", "refs/heads"]),
	]);
	// The main worktree is listed first.
	const main = /^worktree (.+?)\r?$/m.exec(list.stdout)?.[1];
	if (!list.ok || !main) return null;
	const branches = refs.stdout.split("\n").flatMap((ref) => (ref.startsWith("refs/heads/") ? [ref.slice("refs/heads/".length).trim()] : []));
	return { main, current: gitBranch(root), branches, include: await Bun.file(join(main, ".worktreeinclude")).exists() };
}

/** Merged pull requests by their last commit; empty if `gh` is missing or fails. A squash leaves no other trace of the merge. */
async function mergedPullRequests(root: string): Promise<Map<string, number>> {
	if (!Bun.which("gh", { PATH: process.env.PATH })) return new Map();
	const result = await run(["gh", "pr", "list", "--state", "merged", "--json", "number,headRefOid", "--limit", "100"], root, SAFE_CONFIG, 10_000);
	try {
		const data = JSON.parse(result.stdout || "[]") as { number: number; headRefOid: string }[];
		return new Map(data.filter((pr) => Number.isSafeInteger(pr.number)).map((pr) => [pr.headRefOid, pr.number]));
	} catch {
		return new Map();
	}
}

/** The worktrees besides the main one, with what is left in each; null outside a repository. */
export async function gitWorktreeList(root: string): Promise<{ main: string; trees: GitWorktree[] } | null> {
	if (!findGitRepo(root)) return null;
	const [listed, remoteHead, merged] = await Promise.all([
		runGit(root, ["worktree", "list", "--porcelain"]),
		runGit(root, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/HEAD"]),
		mergedPullRequests(root),
	]);
	const blocks = listed.stdout.split(/\r?\n\r?\n/).filter((block) => block.startsWith("worktree "));
	const value = (block: string, key: string) => new RegExp(`^${key} (.+?)\\r?$`, "m").exec(block)?.[1];
	const main = blocks[0] && value(blocks[0], "worktree");
	if (!listed.ok || !main) return null;
	// The default branch on the server; without a remote, what the main folder has checked out.
	const base = remoteHead.stdout.trim() || value(blocks[0]!, "HEAD");
	const trees = await Promise.all(
		blocks.slice(1).map(async (block): Promise<GitWorktree> => {
			const path = value(block, "worktree")!;
			const head = value(block, "HEAD");
			const missing = !existsSync(path);
			const [status, commits] = await Promise.all([
				missing ? { ok: true, stdout: "" } : runGit(path, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", NO_SUBMODULE_FILES]),
				base && head ? runGit(main, ["rev-list", "--count", `${base}..${head}`]) : null,
			]);
			const mergedPr = (head && merged.get(head)) || null;
			return {
				path,
				branch: value(block, "branch")?.replace(/^refs\/heads\//, "") ?? null,
				locked: /^locked\b/m.test(block),
				missing,
				changes: status.ok ? status.stdout.split("\0").filter(Boolean).length : null,
				ahead: mergedPr !== null ? 0 : commits?.ok ? Number(commits.stdout) : null,
				mergedPr,
			};
		}),
	);
	return { main, trees };
}

/** Open issues via the GitHub CLI; null if `gh` is missing or fails (not a GitHub repository, signed out). */
export async function gitIssues(root: string): Promise<GitIssue[] | null> {
	if (!findGitRepo(root) || !Bun.which("gh", { PATH: process.env.PATH })) return null;
	const result = await run(["gh", "issue", "list", "--json", "number,title,updatedAt", "--limit", "50"], root, SAFE_CONFIG, 10_000);
	if (!result.ok) return null;
	try {
		const data = JSON.parse(result.stdout) as GitIssue[];
		return data.filter((issue) => Number.isSafeInteger(issue.number) && typeof issue.title === "string");
	} catch {
		return null;
	}
}
