// Read-only git integration: status, diffs, and the branch's pull request.
// Uses the user's `git` (and `gh` for pull requests); both are optional.

import type { GitFileStatus, GitStatus, PullRequest } from "../shared/config";
import { findGitRepo, gitBranch } from "./roots";

interface RunResult {
	ok: boolean;
	code: number;
	stdout: string;
}

async function run(command: string[], cwd: string): Promise<RunResult> {
	try {
		const proc = Bun.spawn(command, {
			cwd,
			stdout: "pipe",
			stderr: "ignore",
			stdin: "ignore",
			// Never block on a credential or pager prompt.
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat", GH_PROMPT_DISABLED: "1" },
		});
		const stdout = await new Response(proc.stdout).text();
		const code = await proc.exited;
		return { ok: code === 0, code, stdout };
	} catch {
		return { ok: false, code: -1, stdout: "" }; // not installed
	}
}

export const runGit = (cwd: string, args: string[]) =>
	run(["git", "-c", "core.quotepath=off", ...args], cwd);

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
		runGit(root, ["diff", "--shortstat", "HEAD", "--", "."]),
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
	const tracked = await runGit(root, ["ls-files", "--error-unmatch", "--", path]);
	const hasHead = (await runGit(root, ["rev-parse", "--verify", "-q", "HEAD"])).ok;
	if (tracked.ok && hasHead) {
		return (await runGit(root, ["diff", "--no-color", "HEAD", "--", path])).stdout;
	}
	if (tracked.ok) {
		// Repository without commits: compare against the empty tree via the index.
		return (await runGit(root, ["diff", "--no-color", "--cached", "--", path])).stdout;
	}
	// --no-index exits 1 when the files differ; that is the expected case here.
	const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
	return (await runGit(root, ["diff", "--no-color", "--no-index", "--", nullDevice, path])).stdout;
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
	const result = await run(["gh", "pr", "view", "--json", "number,state,url,title,isDraft"], root);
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
