// The server's routes for smoke runs alone (/api/smoke...): what the in-app
// test (src/mainview/smoke.ts) uses to report, to set up its scene in scratch
// folders and to look at what the main process wrote there. Outside a smoke
// run the server does not come here at all (see src/bun/server.ts), and each
// route checks `options.smoke` again.

import { appendFile, mkdir, mkdtemp, readdir, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { addClaudeHooks, codexHooksRegistered, enableCodexHooks, enableOpencodePlugin, hooksRegisteredIn, installAgentHook, opencodePluginRegistered, reportsTurns } from "./agent-hooks";
import { parseToml } from "./codex-config";
import { bundleIcon, dockIconRequested } from "./dock-icon";
import { gitDiff, gitStatus, runGit } from "./git";
import { tidyScrollback } from "./scrollback";
import { saveUserConfig } from "./settings";
import { addStatusLine, statusLineRegisteredIn } from "./usage/claude";
import { parseAntigravityUsage } from "./usage/antigravity";
import { codex } from "./usage/codex";
import { growingLogs } from "./usage/logs";
import { removeLeftovers } from "./verterm-home";
import { installWorktreeCopy } from "./worktree-copy";
import type { SessionState, SmokeReport, VertermConfig } from "../shared/config";
import { json, fail } from "./respond";
import type { RootRegistry } from "./roots";
import type { ServerOptions } from "./server";

/** Answer a smoke-run route, or null if `pathname` is not one. */
export async function handleSmokeApi(pathname: string, request: Request, { options, roots, config }: { options: ServerOptions; roots: RootRegistry; config: VertermConfig }): Promise<Response | null> {
	const isPost = request.method === "POST";
	switch (pathname) {
		case "/api/smoke": {
			if (!isPost || !options.smoke) return fail(404, "not found");
			options.onSmokeReport((await request.json()) as SmokeReport);
			return json({ ok: true });
		}

		case "/api/smoke/opencode-plugin": {
			// The OpenCode plugin, written into a temporary folder of the run's own (never the
			// user's ~/.config/opencode), and a stand-in for OpenCode that runs it (OPENCODE_SMOKE_RUNNER).
			if (!isPost || !options.smoke) return fail(404, "not found");
			if (process.platform === "win32") return fail(400, "POSIX only");
			const dir = await mkdtemp(join(await realpath(tmpdir()).catch(() => tmpdir()), "verterm-smoke-opencode-"));
			try {
				const file = await enableOpencodePlugin(dir, false);
				await enableOpencodePlugin(dir, false); // a second time changes nothing
				const runner = join(dir, "run-plugin.mjs");
				await Bun.write(runner, OPENCODE_SMOKE_RUNNER);
				// The plugin calls ~/.verterm/agent-hook.sh, which smoke runs do not install in the
				// user's home: the runner is started with this folder as its HOME, holding the script.
				await installAgentHook(join(dir, ".verterm", "agent-hook.sh"));
				return json({ file, runner, home: dir, registered: await opencodePluginRegistered(dir), bun: process.execPath });
			} catch (error) {
				return fail(400, error instanceof Error ? error.message : String(error));
			}
		}

		case "/api/smoke/codex-hooks": {
			// Registers the hook with the made-up Codex folder scripts/smoke.mjs sets
			// up ($CODEX_HOME in a temporary folder), never with the user's ~/.codex.
			if (!isPost || !options.smoke) return fail(404, "not found");
			const home = process.env.CODEX_HOME ?? "";
			const temp = await realpath(tmpdir()).catch(() => tmpdir());
			const real = await realpath(home).catch(() => "");
			if (!real.startsWith(temp + sep) || home.includes("'")) {
				return fail(400, "CODEX_HOME is not a temporary folder");
			}
			// `fresh`: a Codex folder that does not exist yet (no config.toml, no hooks.json).
			const { fresh } = (await request.json().catch(() => ({}))) as { fresh?: unknown };
			const folder = fresh === true ? join(home, "fresh", "codex") : home;
			const hookPath = join(folder, "agent-hook.sh");
			const target = { home: folder, hookPath, hookCommand: `'${hookPath}'` };
			try {
				const written = [await enableCodexHooks(target), await enableCodexHooks(target)];
				const config = await Bun.file(join(folder, "config.toml")).text();
				return json({
					written,
					registered: await codexHooksRegistered(target),
					config,
					notify: parseToml(config)?.notify,
					hooks: JSON.parse(await Bun.file(join(folder, "hooks.json")).text()),
				});
			} catch (error) {
				return fail(400, error instanceof Error ? error.message : String(error));
			}
		}

		case "/api/smoke/stale-registrations": {
			// Claude Code's settings that run copies of the scripts left elsewhere by an
			// earlier install, in memory only: nothing is read from or written to ~/.claude.
			if (!isPost || !options.smoke) return fail(404, "not found");
			const stale = (state: string) => ({ hooks: [{ type: "command", command: `~/.old/agent-hook.sh claude ${state}` }] });
			const hooks = {
				hooks: { UserPromptSubmit: [stale("running")], Stop: [{ hooks: [{ type: "command", command: "echo user-hook" }, stale("done").hooks[0]] }] },
			};
			const hooksBefore = hooksRegisteredIn(hooks);
			const reportsBefore = reportsTurns(hooks);
			addClaudeHooks(hooks);
			// As an earlier version registered them: without SessionStart.
			const { SessionStart: _, ...earlier } = hooks.hooks as Record<string, unknown>;
			const earlierHooks = { hooks: earlier };
			const statusLine = { statusLine: { type: "command", command: "~/.old/claude-statusline.sh ~/.claude/my-line.sh" } };
			const statusBefore = statusLineRegisteredIn(statusLine);
			addStatusLine(statusLine);
			// A status line written as a line of shell, not as a program and its arguments.
			const shellLine = { statusLine: { type: "command", command: "input=$(cat); echo \"$input\" | jq -r '.model.id' -" } };
			addStatusLine(shellLine);
			return json({ reportsBefore, earlierRegistered: hooksRegisteredIn(earlierHooks), earlierReports: reportsTurns(earlierHooks), hooksBefore, hooksAfter: hooksRegisteredIn(hooks), hooks, statusBefore, statusAfter: statusLineRegisteredIn(statusLine), statusLine, shellLine });
		}

		case "/api/smoke/scrollback": {
			// The smoke run's own scratch folder: its permissions, and the tidy-up done at launch.
			if (!isPost || !options.smoke) return fail(404, "not found");
			const { tidy } = (await request.json()) as { tidy?: SessionState };
			if (tidy) tidyScrollback(options.scrollback, config, tidy);
			return json(options.scrollback.inspect());
		}

		case "/api/smoke/codex-usage": {
			// Codex's usage read from a session log as the desktop app writes it, in the smoke run's
			// made-up Codex folder (scripts/smoke.mjs sets CODEX_HOME); removed afterwards.
			if (!isPost || !options.smoke) return fail(404, "not found");
			// Only in the scratch Codex folder: never written into (and removed from) the user's own.
			const home = process.env.CODEX_HOME;
			if (!home || !resolve(home).startsWith(resolve(tmpdir()) + sep)) return fail(400, "CODEX_HOME is not a scratch folder");
			const folder = join(home, "sessions", "smoke");
			const log = join(folder, "rollout-smoke.jsonl");
			const at = "2026-11-30T05:50:40.379Z";
			const lines = [
				{ timestamp: "2026-11-30T05:44:03.000Z", type: "session_meta", payload: { id: "smoke", originator: "codex_work_desktop", cwd: "/smoke" } },
				{ timestamp: at, type: "event_msg", payload: { type: "token_count", rate_limits: { primary: { used_percent: 1, window_minutes: 43200, resets_at: Math.floor(Date.now() / 1000) + 86400 }, plan_type: "free" } } },
			];
			await mkdir(folder, { recursive: true });
			await Bun.write(log, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
			try {
				return json({ provider: await codex(Date.now()), at: Date.parse(at) });
			} finally {
				await rm(folder, { recursive: true, force: true });
			}
		}

		case "/api/smoke/config-file": {
			// How a change in the app is saved over a config.json edited by hand since (src/bun/settings.ts).
			// In a scratch folder, removed afterwards: never the user's own file.
			if (!isPost || !options.smoke) return fail(404, "not found");
			const { onDisk, before, edited } = (await request.json()) as Record<"onDisk" | "before" | "edited", unknown>;
			const folder = await mkdtemp(join(tmpdir(), "verterm-smoke-config-"));
			const path = join(folder, "config.json");
			try {
				await Bun.write(path, String(onDisk));
				saveUserConfig(path, edited, before);
				return json({ saved: JSON.parse(await Bun.file(path).text()), files: (await readdir(folder)).length });
			} finally {
				await rm(folder, { recursive: true, force: true });
			}
		}

		case "/api/smoke/git-removed": {
			// The diff of a file taken away with `git rm`, in a scratch repository (removed afterwards):
			// the workspace's own repository and its index are not touched.
			if (!isPost || !options.smoke) return fail(404, "not found");
			const folder = await mkdtemp(join(await realpath(tmpdir()), "verterm-smoke-git-"));
			// Whatever name, signing or line breaks the user's own configuration asks for.
			const git = (...args: string[]) => runGit(folder, ["-c", "user.name=smoke", "-c", "user.email=smoke@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args]);
			try {
				await Bun.write(join(folder, "gone.txt"), "one\ntwo\n");
				for (const step of [["init", "-q"], ["add", "gone.txt"], ["commit", "-q", "-m", "smoke"], ["rm", "-q", "gone.txt"]]) {
					const done = await git(...step);
					if (!done.ok) return fail(500, `git ${step.join(" ")} failed (${done.code})`);
				}
				return json({ files: (await gitStatus(folder)).files, diff: await gitDiff(folder, "gone.txt"), never: await gitDiff(folder, "never.txt") });
			} finally {
				await rm(folder, { recursive: true, force: true });
			}
		}

		case "/api/smoke/task-repo": {
			// A repository of the run's own for "new task in a worktree": <scratch>/repo, so that the
			// worktrees made beside it stay inside <scratch>, which `remove` deletes.
			if (!isPost || !options.smoke) return fail(404, "not found");
			const temp = await realpath(tmpdir());
			const { remove } = (await request.json().catch(() => ({}))) as { remove?: unknown };
			if (typeof remove === "string") {
				const scratch = dirname(resolve(remove));
				if (!scratch.startsWith(join(temp, "verterm-smoke-task-"))) return fail(400, "not a scratch repository");
				await rm(scratch, { recursive: true, force: true });
				return json({});
			}
			const folder = join(await mkdtemp(join(temp, "verterm-smoke-task-")), "repo");
			await mkdir(folder);
			const git = (...args: string[]) => runGit(folder, ["-c", "user.name=smoke", "-c", "user.email=smoke@example.invalid", "-c", "commit.gpgsign=false", ...args]);
			await Bun.write(join(folder, "one.txt"), "one\n");
			// "kept.txt" is ignored but not named: only .env goes into a new worktree.
			await Bun.write(join(folder, ".gitignore"), ".env\nkept.txt\n");
			await Bun.write(join(folder, ".worktreeinclude"), ".env\n");
			await Bun.write(join(folder, ".env"), "SMOKE=1\n");
			await Bun.write(join(folder, "kept.txt"), "kept\n");
			await installWorktreeCopy();
			for (const step of [["init", "-q"], ["add", "one.txt", ".gitignore", ".worktreeinclude"], ["commit", "-q", "-m", "smoke"]]) {
				const done = await git(...step);
				if (!done.ok) return fail(500, `git ${step.join(" ")} failed (${done.code})`);
			}
			return json({ root: roots.info(roots.add(folder)) });
		}

		case "/api/smoke/antigravity-usage": {
			if (!isPost || !options.smoke) return fail(404, "not found");
			const now = Date.now();
			const sample = JSON.stringify({
				status: "SUCCESS",
				command: {
					name: "usage",
					data: {
						groups: [
							{
								name: "Gemini Models",
								buckets: [
									{ id: "gemini-weekly", window: "weekly", remaining_fraction: 0.96, reset_time: new Date(now + 86_400_000 * 6).toISOString() },
									{ id: "gemini-5h", window: "5h", remaining_fraction: 0.86, reset_time: new Date(now + 3_600_000 * 4).toISOString() },
								],
							},
							{
								name: "Claude and GPT models",
								buckets: [{ id: "3p-5h", window: "5h", remaining_fraction: 0.9 }],
							},
						],
					},
				},
			});
			return json({ provider: parseAntigravityUsage(sample, now) });
		}

		case "/api/smoke/growing-log": {
			// How a growing session log is read (src/bun/usage/logs.ts): only what was
			// added, a half-written line once it is whole, and from the start once the
			// file is rewritten shorter. In a scratch folder, removed afterwards.
			if (!isPost || !options.smoke) return fail(404, "not found");
			const folder = await mkdtemp(join(tmpdir(), "verterm-smoke-log-"));
			const path = join(folder, "session.jsonl");
			const line = (n: number) => `${JSON.stringify({ usage: n, text: "あ".repeat(50) })}\n`;
			const logs = growingLogs('"usage"', (value) => (typeof value.usage === "number" ? value.usage : null));
			const read = async () => {
				const found = [...(await logs.read({ path, size: (await stat(path)).size }))];
				return { found, bytesRead: logs.bytesRead(), opens: logs.opens(), size: (await stat(path)).size };
			};
			try {
				await Bun.write(path, line(1) + line(2) + line(3).slice(0, 20));
				const first = await read();
				await appendFile(path, line(3).slice(20) + line(4));
				const grown = await read();
				const unchanged = await read();
				await Bun.write(path, line(9));
				const rewritten = await read();
				return json({ first, grown, unchanged, rewritten });
			} finally {
				await rm(folder, { recursive: true, force: true });
			}
		}

		case "/api/smoke/agent-hook": {
			// verTerm's real hook script in the smoke run's made-up home, next to what an earlier
			// version left there (src/bun/verterm-home.ts): the prompt hook's folder, turned on, the
			// status line's per-session copies and the task queue judge's folder. `left` is what
			// launch's tidy-up leaves of them.
			if (!isPost || !options.smoke || !options.smokeHome) return fail(404, "not found");
			const home = options.smokeHome;
			const dir = join(home, ".verterm");
			const script = join(dir, "agent-hook.sh");
			await installAgentHook(script);
			const { tidy } = (await request.json().catch(() => ({}))) as { tidy?: unknown };
			if (tidy === true) {
				await mkdir(join(dir, "prompt-judge"), { recursive: true });
				await Bun.write(join(dir, "prompt-judge", "on"), "");
				await mkdir(join(dir, "claude-status"), { recursive: true });
				await Bun.write(join(dir, "claude-status", "smoke-session.json"), "{}");
				await Bun.write(join(dir, "claude-status.json"), "{}");
				await mkdir(join(dir, "judge"), { recursive: true });
				await removeLeftovers(dir);
			} else {
				// Left in place, as by an earlier version: the hook must not wait on it.
				await mkdir(join(dir, "prompt-judge"), { recursive: true });
				await Bun.write(join(dir, "prompt-judge", "on"), "");
			}
			return json({ home, script, left: (await readdir(dir)).sort() });
		}

		case "/api/smoke/pets": {
			// The desktop pet's state files verTerm wrote, in the smoke run's made-up home (see pets.ts).
			if (!isPost || !options.smoke || !options.smokeHome) return fail(404, "not found");
			const dir = join(options.smokeHome, "claude-pets", "sessions");
			const files: Record<string, unknown> = {};
			for (const name of (await readdir(dir)).sort()) {
				if (name.endsWith(".json") && !name.startsWith(".")) files[name] = JSON.parse(await Bun.file(join(dir, name)).text());
			}
			return json({ files });
		}

		case "/api/smoke/folder-layout": {
			// A scratch folder in the smoke workspace (samples/smoke-layout), with `text` as its
			// .verterm/layout.json (none when null), opened as a root; `remove` deletes it;
			// `notFolder` makes .verterm a plain file.
			if (!isPost || !options.smoke) return fail(404, "not found");
			const { text, remove, notFolder } = (await request.json().catch(() => ({}))) as { text?: unknown; remove?: unknown; notFolder?: unknown };
			const folder = join(options.root, "smoke-layout");
			if (remove === true) {
				// Windows keeps the folder busy while a closed terminal's shell is still on its way out.
				for (let attempt = 0; ; attempt++) {
					try {
						await rm(folder, { recursive: true, force: true });
						break;
					} catch (error) {
						if (attempt >= 40 || (error as NodeJS.ErrnoException).code !== "EBUSY") throw error;
						await Bun.sleep(250);
					}
				}
				return json({ ok: true });
			}
			if (notFolder === true) {
				// .verterm as a plain file: its layout.json is there to look for but cannot be read.
				await rm(join(folder, ".verterm"), { recursive: true, force: true });
				await Bun.write(join(folder, ".verterm"), "not a folder");
				return json({ root: roots.info(roots.add(folder)) });
			}
			await mkdir(join(folder, ".verterm"), { recursive: true });
			await mkdir(join(folder, "sub"), { recursive: true });
			if (typeof text === "string") await Bun.write(join(folder, ".verterm", "layout.json"), text);
			else await rm(join(folder, ".verterm", "layout.json"), { force: true });
			return json({ root: roots.info(roots.add(folder)) });
		}

		case "/api/smoke/info-plist": {
			// The running app's Info.plist (macOS): the usage descriptions scripts/mac-info-plist.mjs adds,
			// and whether launching read the bundle's icon and asked for it in the Dock (src/bun/dock-icon.ts).
			if (!options.smoke) return fail(404, "not found");
			if (process.platform !== "darwin") return json({ microphone: null, dockIcon: false });
			const plist = resolve(dirname(process.execPath), "..", "Info.plist");
			const result = Bun.spawnSync(["/usr/bin/plutil", "-extract", "NSMicrophoneUsageDescription", "raw", "-o", "-", plist]);
			return json({ microphone: result.exitCode === 0 ? result.stdout.toString().trim() : null, plist, dockIcon: dockIconRequested(), icon: bundleIcon() });
		}

		case "/api/smoke/snapshot": {
			if (!isPost || !options.smoke) return fail(404, "not found");
			const { name } = (await request.json()) as { name?: unknown };
			if (typeof name !== "string" || !/^[a-z0-9-]{1,40}$/.test(name)) return fail(400, "bad name");
			return json({ path: options.onSmokeSnapshot(name) });
		}

		case "/api/smoke/window-size": {
			if (!options.smoke) return fail(404, "not found");
			if (isPost) {
				const { width, height } = (await request.json()) as { width?: unknown; height?: unknown };
				const valid = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 200 && value <= 4000;
				if (!valid(width) || !valid(height)) return fail(400, "bad size");
				options.windowSize.set(width, height);
			}
			return json(options.windowSize.get());
		}
	}
	return null;
}

/**
 * Smoke runs only: what OpenCode does with verTerm's plugin (src/bun/agent-hooks.ts),
 * acted out. Run with Bun in a terminal: `bun run-plugin.mjs <plugin file>`. It
 * calls the plugin's setup with a context whose event stream plays a turn: a
 * permission asked and answered, and a subagent's session that ends before the
 * turn does. "STEP n" is printed after each event, "CLEANED" after the cleanup (which also
 * removes the temporary folder).
 */
const OPENCODE_SMOKE_RUNNER = `import { rmSync } from "node:fs";
import { dirname } from "node:path";
const plugin = (await import(process.argv[2])).default;
// Every event the plugin handles: it must ask for each of them.
const handled = [
	"session.execution.started",
	"session.execution.succeeded",
	"session.execution.failed",
	"session.execution.interrupted",
	"permission.asked",
	"permission.replied",
	"form.created",
	"form.replied",
];
// "short": a turn that starts and asks, quickly (run without a terminal, where nothing must show).
const short = process.argv[3] === "short";
const steps = short
	? [
			["session.execution.started", "main"],
			["permission.asked", "main"],
		]
	: [
			["session.execution.started", "main"],
			["permission.asked", "main"],
			["permission.replied", "main"],
			["session.execution.started", "subagent"],
			["session.execution.succeeded", "subagent"],
			["session.execution.succeeded", "main"],
		];
const gap = short ? 300 : 2500;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
let wanted = [];
const ctx = {
	event: {
		subscribe(options) {
			wanted = options?.types ?? [];
			return (async function* () {
				for (const [index, [type, sessionID]] of steps.entries()) {
					await sleep(index === 0 ? 500 : gap);
					if (wanted.includes(type)) yield { type, data: { sessionID } };
					console.log("STEP " + (index + 1));
				}
			})();
		},
	},
};
const cleanup = await plugin.setup(ctx);
await sleep(500 + gap * steps.length + (short ? 1000 : 3000));
console.log("SUBSCRIBED " + handled.every((type) => wanted.includes(type)));
await cleanup?.();
await sleep(500);
rmSync(dirname(process.argv[2]), { recursive: true, force: true }); // the run's own temporary folder
console.log("CLEANED");
`;
