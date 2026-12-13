// Build a .tex file with the user's TeX (LuaLaTeX by default) and read its
// .log for errors and warnings. TeX is not bundled: the command is whatever
// the settings say, run without a shell, with the file name as its last argument.
//
// Windows: not tried. MiKTeX and TeX Live put their commands on PATH and write
// the same .log, so it should work as is; see docs/platforms.md.

import { realpathSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { parseTexLog, splitCommand, texRootComment, type TexBuildResult, type TexIssue, type TexTarget } from "../shared/tex";
import { isInside } from "./roots";

/** A build that takes longer is stopped (a document waiting for input, a runaway macro). */
const BUILD_TIMEOUT_MS = 5 * 60_000;
/** How much of the command's own output is kept for a failure the log does not explain. */
const OUTPUT_TAIL = 1500;

/** Root-relative, with forward slashes (as the view addresses files). */
const toRelative = (root: string, path: string) => relative(root, path).split(sep).join("/");

/**
 * The file to build for `file` (absolute, inside `root`): the one its
 * `%!TEX root` comment names, else itself. Throws when the comment names a
 * file that is missing, is not a .tex file, or lies outside the folder.
 * `root` is already resolved (RootRegistry keeps folders as their realpath),
 * so it compares with the resolved `source` even through a symbolic link.
 */
export async function texTarget(root: string, file: string): Promise<TexTarget> {
	const head = (await readFile(file, "utf8")).slice(0, 8192);
	const named = texRootComment(head);
	let source = file;
	if (named) {
		try {
			source = realpathSync(resolve(dirname(file), named));
		} catch {
			throw new Error(`%!TEX root のファイル「${named}」が見つかりません`);
		}
		if (!isInside(root, source)) throw new Error(`%!TEX root のファイル「${named}」がフォルダーの外にあります`);
		if (extname(source).toLowerCase() !== ".tex") throw new Error(`%!TEX root のファイル「${named}」は .tex ではありません`);
	}
	const pdf = join(dirname(source), `${basename(source, extname(source))}.pdf`);
	return { source: toRelative(root, source), pdf: toRelative(root, pdf) };
}

/**
 * One build per document at a time, keyed by the file actually built (the
 * `%!TEX root`): saving a chapter and its main file both build main.tex, and
 * two TeX runs writing the same .aux, .log and .pdf would spoil them. A
 * request during a build gets one more build after it.
 */
const builds = new Map<string, { running: Promise<TexBuildResult>; again: Promise<TexBuildResult> | null }>();

/**
 * Build `file` (absolute, inside `root`, a .tex file), or the file its
 * `%!TEX root` names. While a build of the same document runs, the requests
 * that come in share a single build that starts once it ends, so it sees the
 * newest text and builds never overlap.
 */
export async function buildTex(root: string, file: string, command: string): Promise<TexBuildResult> {
	const target = await texTarget(root, file);
	const key = join(root, target.source);
	const start = () => {
		const running = run(root, target, command);
		builds.set(key, { running, again: null });
		void running.catch(() => {}).finally(() => {
			if (builds.get(key)?.running === running) builds.delete(key);
		});
		return running;
	};
	const queued = builds.get(key);
	if (!queued) return start();
	queued.again ??= queued.running.catch(() => {}).then(start);
	return queued.again;
}

async function run(root: string, target: TexTarget, command: string): Promise<TexBuildResult> {
	const source = join(root, target.source);
	const result = (errors: TexIssue[], warnings: TexIssue[] = []): TexBuildResult => ({ ok: errors.length === 0, ...target, errors, warnings });
	const fail = (message: string) => result([{ message, file: target.source, line: null }]);

	const args = splitCommand(command);
	if (args.length === 0) return fail("ビルドのコマンドが空です。設定の「ビルドのコマンド」を指定してください");
	const folder = dirname(source);
	const startedAt = Date.now();
	let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
	try {
		// No shell: the file name is one argument, whatever spaces or characters it has.
		// A name starting with "-" is given as "./-…", so TeX cannot take it for an option (-lua=…, -jobname=…).
		const name = basename(source);
		// env is passed so the command is found on the PATH extendPath() added to (/Library/TeX/texbin
		// when started from Finder); without it Bun uses the PATH the app started with (see run.ts).
		proc = Bun.spawn([...args, name.startsWith("-") ? `./${name}` : name], {
			cwd: folder,
			env: { ...process.env },
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
	} catch {
		return fail(`「${args[0]}」が見つかりません。TeX をインストールするか、設定の「ビルドのコマンド」を変えてください`);
	}
	// On time out the command is killed and its output is not waited for: a
	// process it started (lualatex under latexmk) may live on and hold the pipes.
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expired = new Promise<null>((resolve) => {
		timer = setTimeout(() => {
			proc.kill();
			resolve(null);
		}, BUILD_TIMEOUT_MS);
	});
	const finished = await Promise.race([Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]), expired]).finally(() =>
		clearTimeout(timer),
	);
	if (!finished) return fail(`ビルドが ${BUILD_TIMEOUT_MS / 60_000} 分で終わらなかったため、止めました（ビルドが起動したプログラムは、残っていることがあります）`);
	const [stdout, stderr, code] = finished;

	// The log of this run (a command that writes it elsewhere leaves an old one, or none).
	const logPath = join(folder, `${basename(source, extname(source))}.log`);
	const log = await stat(logPath)
		.then((info) => (info.mtimeMs >= startedAt - 1000 ? readFile(logPath, "utf8") : ""))
		.catch(() => "");
	const parsed = parseTexLog(log);
	// The log names files relative to the folder TeX ran in; the view wants
	// root-relative paths, and only for files it may open.
	const place = (issue: TexIssue): TexIssue => {
		if (!issue.file) return { ...issue, file: target.source };
		const absolute = resolve(folder, issue.file);
		return { ...issue, file: isInside(root, absolute) ? toRelative(root, absolute) : null };
	};
	const errors = parsed.errors.map(place);
	const warnings = parsed.warnings.map(place);
	if (code !== 0 && errors.length === 0) {
		const output = `${stdout}\n${stderr}`.trim().slice(-OUTPUT_TAIL);
		errors.push({ message: `ビルドが失敗しました（終了コード ${code}）${output ? `\n${output}` : ""}`, file: target.source, line: null });
	}
	return result(errors, warnings);
}
