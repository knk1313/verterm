// The `verterm` command: programs in verTerm's terminals split panes, type
// into a pane, notify and show a status line through it (Issue #94).
//
// How a request travels:
//   verterm split right   (a program in a verTerm terminal)
//     -> POST http://127.0.0.1:<port>/control, with the control key  (this file)
//     -> the view picks it up (GET /api/control/next, a long poll)   (src/mainview/control.ts)
//     -> carries it out and answers (POST /api/control/reply)
//     -> the answer goes back to the command.
//
// Who may ask: typing into a pane runs anything the shell runs, so the door
// is only for verTerm's own terminals. The control key is random per launch
// and separate from the page's token (which also opens the files); verTerm
// hands it to its shells in VERTERM_CONTROL_KEY and nowhere else (not in a
// file). A request must also come from loopback with the loopback Host (the
// server checks both for every request), carry no Origin (a web page always
// sends one, so no page can call it even if it learned the key), and be JSON.
// Programs outside verTerm cannot use it: a setting to allow that is left for
// when it is needed (agent-remote), see docs/features.md.

import { join } from "node:path";
import { type ControlReply, type ControlRequest, parseControlRequest } from "../shared/control";
import { CHILD_RULES, GUIDE } from "../shared/task-guide";
import { installScript, VERTERM_HOME } from "./verterm-home";

/** How long a request waits for the view to answer. */
const ANSWER_MS = 15_000;
/** How long the view's poll waits for a request before it asks again (under Bun's 10 s idle timeout, to be safe). */
const POLL_MS = 8_000;
/** Bytes a request may have. */
const MAX_BODY = 64 * 1024;

interface Pending {
	id: number;
	request: ControlRequest;
	answer: (reply: ControlReply) => void;
}

export class ControlHub {
	readonly key = crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
	private nextId = 1;
	/** Asked, not yet picked up by the view. */
	private queue: Pending[] = [];
	/** Picked up by the view, waiting for its answer. */
	private sent = new Map<number, Pending>();
	/** The view's poll waiting for a request. */
	private polls: ((pending: Pending | null) => void)[] = [];

	/**
	 * POST /control: the command's request. `keepOpen` runs once the key is
	 * checked: the answer may take up to ANSWER_MS, past Bun's 10 s request
	 * timeout, and only a caller with the key may hold a request that long.
	 */
	async handle(request: Request, keepOpen?: () => void): Promise<Response> {
		const fail = (status: number, error: string) => Response.json({ ok: false, error }, { status });
		if (request.method !== "POST") return fail(405, "method not allowed");
		if (request.headers.get("origin") !== null) return fail(403, "requests from web pages are not accepted");
		if (!sameKey(request.headers.get("authorization") ?? "", `Bearer ${this.key}`)) return fail(401, "bad control key");
		keepOpen?.();
		if (!(request.headers.get("content-type") ?? "").startsWith("application/json")) return fail(415, "send JSON");
		if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY) return fail(413, "request too large");
		const bytes = await request.arrayBuffer();
		if (bytes.byteLength > MAX_BODY) return fail(413, "request too large");
		let body: unknown;
		try {
			body = JSON.parse(new TextDecoder().decode(bytes));
		} catch {
			return fail(400, "bad JSON");
		}
		const parsed = parseControlRequest(body);
		if (typeof parsed === "string") return fail(400, parsed);
		const reply = await this.ask(parsed);
		return Response.json(reply, { status: reply.ok ? 200 : 400 });
	}

	/**
	 * GET /api/control/next: the next request for the view, or null after a while.
	 * `gone` fires when the view's request is cut (the page reloads): a request is
	 * then not handed to a poll that nobody reads.
	 */
	next(gone?: AbortSignal): Promise<{ id: number; request: ControlRequest } | null> {
		if (gone?.aborted) return Promise.resolve(null);
		const ready = this.queue.shift();
		if (ready) return Promise.resolve(this.hand(ready));
		return new Promise((done) => {
			const stop = () => {
				clearTimeout(timer);
				gone?.removeEventListener("abort", stop);
				this.polls = this.polls.filter((waiting) => waiting !== poll);
				done(null);
			};
			const poll = (pending: Pending | null) => {
				clearTimeout(timer);
				gone?.removeEventListener("abort", stop);
				done(pending ? this.hand(pending) : null);
			};
			const timer = setTimeout(stop, POLL_MS);
			gone?.addEventListener("abort", stop);
			this.polls.push(poll);
		});
	}

	/** POST /api/control/reply: the view's answer to request `id`. */
	reply(id: unknown, reply: unknown): boolean {
		const pending = typeof id === "number" ? this.sent.get(id) : undefined;
		if (!pending) return false;
		this.sent.delete(id as number);
		pending.answer(isReply(reply) ? reply : { ok: false, error: "the app gave no answer" });
		return true;
	}

	private hand(pending: Pending) {
		this.sent.set(pending.id, pending);
		return { id: pending.id, request: pending.request };
	}

	private ask(request: ControlRequest): Promise<ControlReply> {
		return new Promise((done) => {
			const pending: Pending = {
				id: this.nextId++,
				request,
				answer: (reply) => {
					clearTimeout(timer);
					done(reply);
				},
			};
			const timer = setTimeout(() => {
				this.queue = this.queue.filter((waiting) => waiting !== pending);
				this.sent.delete(pending.id);
				done({ ok: false, error: "the app did not answer in time" });
			}, ANSWER_MS);
			const poll = this.polls.shift();
			if (poll) poll(pending);
			else this.queue.push(pending);
		});
	}
}

const isReply = (value: unknown): value is ControlReply =>
	!!value &&
	typeof value === "object" &&
	(((value as ControlReply).ok === true && typeof (value as { result?: unknown }).result === "object") ||
		((value as ControlReply).ok === false && typeof (value as { error?: unknown }).error === "string"));

/** Compare in constant time: the key must not leak through how fast a wrong one fails. */
function sameKey(given: string, expected: string): boolean {
	const a = new TextEncoder().encode(given);
	const b = new TextEncoder().encode(expected);
	let diff = a.length ^ b.length;
	for (let i = 0; i < b.length; i++) diff |= (a[i] ?? 0) ^ b[i]!;
	return diff === 0;
}

/**
 * The command itself, run with verTerm's own Bun (VERTERM_BUN). It reads the
 * address and key verTerm put in its environment; nothing else knows them.
 */
export const CLI_SCRIPT = `// verTerm's command: written by verTerm at launch, do not edit (see docs/features.md).
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
const GUIDE = ${JSON.stringify(GUIDE)};
const CHILD_RULES = ${JSON.stringify(CHILD_RULES)};
const USAGE = \`usage:
  verterm list [--json]
  verterm split right|down [--pane <id>] [--cmd <command>]
  verterm send [--pane <id>] <text>
  verterm send-key [--pane <id>] <key>      (enter, tab, escape, backspace, up, down, left, right, ctrl-c, ctrl-d, ctrl-z, ctrl-l)
  verterm notify [--pane <id>] [--title <title>] [--body <body>]
  verterm status set <key> <text> [--pane <id>]
  verterm status clear <key> [--pane <id>]
  verterm task start --branch <name> [--base <branch>] [--title <title>]   (instructions on standard input)
  verterm task wait | list [--json]
  verterm task send <branch>   (message on standard input)
  verterm task guide           (how an agent uses these)
Without --pane, the pane the command runs in.\`;
const url = process.env.VERTERM_CONTROL;
const key = process.env.VERTERM_CONTROL_KEY;
const fail = (message, code = 1) => {
	console.error("verterm: " + message);
	process.exit(code);
};
const args = process.argv.slice(2);
if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
	console.log(USAGE);
	process.exit(args.length === 0 ? 2 : 0);
}
if (args[0] === "task" && args[1] === "guide") {
	console.log(GUIDE);
	process.exit(0);
}
if (!url || !key) fail("not in a verTerm terminal (VERTERM_CONTROL is not set)");
const options = {};
const words = [];
for (let i = 0; i < args.length; i++) {
	const arg = args[i];
	if (arg === "--json") options.json = true;
	else if (arg === "--pane" || arg === "--cmd" || arg === "--title" || arg === "--body" || arg === "--branch" || arg === "--base") {
		if (i + 1 >= args.length) fail(arg + " needs a value", 2);
		options[arg.slice(2)] = args[++i];
	} else if (arg === "--") {
		words.push(...args.slice(i + 1));
		break;
	} else words.push(arg);
}
const pane = options.pane ?? process.env.VERTERM_PANE_ID ?? null;
const [command, ...rest] = words;
/** Ask verTerm, and give its answer; on a refusal, say why and end. */
const ask = async (request) => {
	let response;
	try {
		response = await fetch(url, { method: "POST", headers: { authorization: "Bearer " + key, "content-type": "application/json" }, body: JSON.stringify(request) });
	} catch (error) {
		fail("verTerm did not answer (" + (error?.message ?? error) + ")");
	}
	const reply = await response.json().catch(() => ({ ok: false, error: "HTTP " + response.status }));
	if (!reply.ok) fail(reply.error);
	return reply.result ?? {};
};
/** The words after the command, or else what is on standard input. */
const wordsOrInput = async (given) => {
	const text = given.length > 0 ? given.join(" ") : process.stdin.isTTY ? "" : await Bun.stdin.text();
	if (!text.trim()) fail("no text (give it on standard input)", 2);
	return text;
};
const PHASES = { starting: "準備中", running: "実行中", waiting: "ユーザーの答えを待っている", done: "完了", failed: "始められなかった", ended: "エージェントが終了した", closed: "画面が閉じられた" };
const showTask = (task) => {
	console.log("[" + PHASES[task.phase] + "] " + task.branch + (task.title !== task.branch ? "（" + task.title + "）" : ""));
	console.log("  元のブランチ: " + task.base + "  フォルダー: " + task.folder);
	if (task.detail) console.log(task.detail);
	if (task.reply) console.log("--- 子の返答 ---\\n" + task.reply + "\\n--- ここまで ---");
};
async function runTask(name, given) {
	if (name === "start") {
		if (!options.branch) fail("task start needs --branch <name>", 2);
		const instructions = await wordsOrInput(given);
		if (instructions.length > 50000) fail("instructions too long (up to 50000 characters)");
		// Beside this script's folder (~/.verterm/tasks), readable by the user only. A day is long enough for the child to have read its own.
		const folder = join(import.meta.dir, "..", "tasks");
		await mkdir(folder, { recursive: true, mode: 0o700 });
		for (const old of await readdir(folder)) {
			if (!/^[0-9a-f-]{36}[.]md$/.test(old)) continue;
			const file = join(folder, old);
			if (Date.now() - ((await stat(file).catch(() => null))?.mtimeMs ?? Date.now()) > 86400000) await rm(file, { force: true });
		}
		const prompt = join(folder, crypto.randomUUID() + ".md");
		await writeFile(prompt, instructions.trimEnd() + CHILD_RULES, { mode: 0o600 });
		const { tasks } = await ask({ op: "task-start", pane, branch: options.branch, base: options.base ?? null, title: options.title ?? null, prompt });
		console.log("子を始めました");
		return showTask(tasks[0]);
	}
	if (name === "send") {
		const [branch, ...message] = given;
		if (!branch) fail("task send <branch>", 2);
		await ask({ op: "task-send", pane, branch, text: await wordsOrInput(message) });
		return console.log("送りました");
	}
	if (name === "list") {
		const { tasks } = await ask({ op: "task-list", pane });
		if (options.json) return console.log(JSON.stringify(tasks, null, 2));
		if (tasks.length === 0) console.log("子はいません");
		return tasks.forEach(showTask);
	}
	if (name !== "wait") fail("task start | wait | list | send | guide", 2);
	for (;;) {
		const { tasks, working } = await ask({ op: "task-take", pane });
		if (tasks.length > 0) {
			tasks.forEach(showTask);
			return console.log(working > 0 ? "まだ働いている子が " + working + " つあります。続けて待つには、もう一度 verterm task wait を実行してください" : "働いている子はもういません");
		}
		if (working === 0) return console.log("働いている子はいません");
		await Bun.sleep(2000);
	}
}
if (command === "task") {
	await runTask(rest[0], rest.slice(1));
	process.exit(0);
}
let request;
switch (command) {
	case "list":
		request = { op: "list" };
		break;
	case "split":
		if (rest[0] !== "right" && rest[0] !== "down") fail("split right|down", 2);
		request = { op: "split", pane, direction: rest[0], command: options.cmd ?? null };
		break;
	case "send":
		if (rest.length === 0) fail("send needs text", 2);
		request = { op: "send", pane, text: rest.join(" ") };
		break;
	case "send-key":
		if (rest.length !== 1) fail("send-key needs one key", 2);
		request = { op: "send-key", pane, key: rest[0] };
		break;
	case "notify":
		request = { op: "notify", pane, title: options.title ?? "", body: options.body ?? rest.join(" ") };
		break;
	case "status":
		if (rest[0] === "set" && rest.length >= 3) request = { op: "status-set", pane, key: rest[1], text: rest.slice(2).join(" ") };
		else if (rest[0] === "clear" && rest.length === 2) request = { op: "status-clear", pane, key: rest[1] };
		else fail("status set <key> <text> | status clear <key>", 2);
		break;
	default:
		fail("unknown command " + JSON.stringify(command) + "\\n" + USAGE, 2);
}
const result = await ask(request);
if (command === "list" && !options.json) {
	for (const workspace of result.workspaces ?? []) {
		console.log((workspace.current ? "* " : "  ") + workspace.name + "  " + workspace.path);
		for (const item of workspace.panes) console.log("    " + item.id + (item.focused ? " *" : "  ") + " " + item.title + (item.cwd ? "  (" + item.cwd + ")" : ""));
	}
} else if (command === "list" || command === "split") console.log(command === "split" && !options.json ? result.pane : JSON.stringify(result, null, 2));
`;

/** Where the command goes: <home>/bin, put first on the PATH of verTerm's shells. */
export const cliDir = (home = VERTERM_HOME) => join(home, "bin");

/** Write the command (and its POSIX and Windows launchers) into `dir`. Throws on failure. */
export async function installCli(dir = cliDir()) {
	await installScript(join(dir, "verterm.mjs"), CLI_SCRIPT, 0o644);
	// Bun reads bunfig.toml (preload) and .env from the directory it runs in, and the command is
	// run in any folder, a freshly cloned one too: run it from its own folder, with no .env.
	// Without VERTERM_BUN (outside verTerm, or under sudo or env -i) say so, as verterm.mjs does without its address.
	const outside = "verterm: not in a verTerm terminal, VERTERM_BUN is not set";
	await installScript(
		join(dir, "verterm"),
		`#!/bin/sh\nif [ -z "$VERTERM_BUN" ]; then echo "${outside}" >&2; exit 1; fi\ncd "$(dirname "$0")" || exit 1\nexec "$VERTERM_BUN" --no-env-file ./verterm.mjs "$@"\n`,
	);
	// A .cmd runs inside the calling cmd.exe: without setlocal its `cd` would move the user's prompt
	// into this folder (PowerShell runs it in a child cmd.exe, so it is not affected).
	await installScript(
		join(dir, "verterm.cmd"),
		`@echo off\r\nsetlocal\r\nif not defined VERTERM_BUN (echo ${outside} 1>&2& exit /b 1)\r\ncd /d "%~dp0" || exit /b 1\r\n"%VERTERM_BUN%" --no-env-file .\\verterm.mjs %*\r\nexit /b %ERRORLEVEL%\r\n`,
	);
}
