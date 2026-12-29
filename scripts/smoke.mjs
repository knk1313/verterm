#!/usr/bin/env node
// End-to-end smoke test, identical on macOS and Windows:
//
//   1. build the dev bundle            (npx electrobun build --env=dev)
//   2. launch the real app with VERTERM_SMOKE=1 and samples/ as the workspace
//   3. the view tests itself inside the real webview (src/mainview/smoke.ts):
//        app-launch / terminal / markdown / pdf / ...
//        (the full list is in docs/testing.md)
//   4. the Bun process writes smoke-result.json; this script prints it and
//      exits non-zero if any check failed.
//
// Usage: node scripts/smoke.mjs [--skip-build]

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const isWindows = process.platform === "win32";
const resultFile = join(root, "smoke-result.json");
// Longer than the app's own limit (SMOKE_TIMEOUT_MS in src/bun/index.ts), after which it reports by itself.
const TIMEOUT_MS = 480_000;

function findLauncher(dir, depth = 0) {
	if (depth > 8 || !existsSync(dir)) return null;
	const names = isWindows ? ["launcher.exe"] : ["launcher"];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isFile() && names.includes(entry.name)) return full;
	}
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (!entry.isDirectory() || entry.name === "node_modules") continue;
		const found = findLauncher(join(dir, entry.name), depth + 1);
		if (found) return found;
	}
	return null;
}

if (!process.argv.includes("--skip-build")) {
	console.log("› building dev bundle…");
	const build = spawnSync("npx", ["electrobun", "build", "--env=dev"], {
		cwd: root,
		stdio: "inherit",
		shell: isWindows, // npx is npx.cmd on Windows
	});
	if (build.status !== 0) process.exit(build.status ?? 1);
}

const launcher = findLauncher(join(root, "build"));
if (!launcher) {
	console.error("✗ could not find the built launcher under build/");
	process.exit(1);
}
console.log(`› launching ${launcher}`);

// A Claude Code configuration folder of its own, holding two made-up session
// transcripts: one waiting for a command to be allowed, one finished. The app
// reads transcripts only inside $CLAUDE_CONFIG_DIR/projects (or ~/.claude/projects),
// and the user's own folder is not touched.
const claudeDir = mkdtempSync(join(tmpdir(), "verterm-smoke-claude-"));
process.on("exit", () => rmSync(claudeDir, { recursive: true, force: true })); // also on Ctrl+C or a failure
process.on("SIGINT", () => process.exit(130));
const transcripts = join(claudeDir, "projects", "smoke");
mkdirSync(transcripts, { recursive: true });
const jsonl = (...entries) => entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
const prompt = { type: "user", message: { role: "user", content: "テストを流して" } };
const toolUse = { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "npm test" } }] } };
writeFileSync(join(transcripts, "waiting.jsonl"), jsonl(prompt, { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "テストを流します。" }] } }, toolUse));
writeFileSync(
	join(transcripts, "done.jsonl"),
	jsonl(
		prompt,
		toolUse,
		{ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }] } },
		{ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "## 結果\n\n**テストはすべて通りました**。\n詳しくは下に書きます。" }] } },
	),
);

// A conversation for the rendered view ("conversation" check): prose, a run of
// tool calls, and an edit with the patch Claude Code records.
const says = (content) => ({ type: "assistant", message: { role: "assistant", content } });
const answers = (id, content, extra = {}) => ({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] }, ...extra });
writeFileSync(
	join(transcripts, "conversation.jsonl"),
	jsonl(
		prompt,
		says([{ type: "text", text: "## 調べます\n\n**設定**を読みます。![図](https://example.invalid/figure.png)\n\n```ts\nconst answer = 42;\n```" }]),
		says([{ type: "tool_use", id: "toolu_a", name: "Bash", input: { command: "ls src" } }]),
		answers("toolu_a", "conversation-smoke-output"),
		says([{ type: "tool_use", id: "toolu_b", name: "Read", input: { file_path: "/tmp/settings.ts" } }]),
		answers("toolu_b", [{ type: "text", text: "export {};" }]),
		says([{ type: "tool_use", id: "toolu_c", name: "Edit", input: { file_path: "/tmp/settings.ts", old_string: "const size = 1;", new_string: "const size = 2;" } }]),
		answers("toolu_c", "updated", { toolUseResult: { structuredPatch: [{ oldStart: 7, oldLines: 1, newStart: 7, newLines: 1, lines: ["-const size = 1;", "+const size = 2;"] }] } }),
		says([{ type: "text", text: "直しました。" }]),
		{ type: "user", message: { role: "user", content: "<bash-input>git pull</bash-input>" } },
		{ type: "user", message: { role: "user", content: "<bash-stdout>bang-smoke-output</bash-stdout><bash-stderr></bash-stderr>" } },
		// Sent while the agent worked, with an image; the line is longer than one read (MAX_READ_BYTES in src/bun/agent-conversation.ts).
		{
			type: "attachment",
			padding: "x".repeat(3 * 1024 * 1024),
			attachment: {
				type: "queued_command",
				commandMode: "prompt",
				origin: { kind: "human" },
				prompt: [
					{ type: "text", text: "[Image #1]" },
					{ type: "image", source: { type: "base64", media_type: "image/png", data: readFileSync(join(root, "assets/icon-256.png")).toString("base64") } },
				],
			},
		},
	),
);

// A transcript outside the projects folder, and a link to it from inside: neither may be read.
const outside = join(claudeDir, "outside.jsonl");
writeFileSync(outside, jsonl(prompt, toolUse));
if (!isWindows) symlinkSync(outside, join(transcripts, "link.jsonl"));

// A Codex folder of its own ($CODEX_HOME), with settings of the kind a user
// already has: a commented config.toml with a notify command of their own (a
// script that prints what it was called with), a table of trusted hooks, and a
// hooks.json with a hook of their own. The "codex-state" check registers
// verTerm's hook here and checks that all of it is kept; ~/.codex is not touched.
const codexDir = mkdtempSync(join(tmpdir(), "verterm-smoke-codex-"));
process.on("exit", () => rmSync(codexDir, { recursive: true, force: true }));
const previousNotify = join(codexDir, "prev-notify.sh");
writeFileSync(previousNotify, "#!/bin/sh\nprintf 'PREV-NOTIFY[%s]\\n' \"$*\"\n", { mode: 0o755 });
writeFileSync(
	join(codexDir, "config.toml"),
	[
		"# my Codex settings (keep this comment)",
		'model = "gpt-5.5"',
		"notify = [",
		`  ${JSON.stringify(previousNotify)}, # my own notifier`,
		'  "--from-codex",',
		"]",
		"",
		"[tui]",
		"notifications = true # inline comment",
		"",
		'[hooks.state."/somewhere/hooks.json:stop:0:0"]',
		'trusted_hash = "sha256:0123"',
		"",
		"[profiles.fast]",
		'model = "gpt-5.5-mini"',
		"",
	].join("\n"),
);
// A copy of verTerm's hook left elsewhere by an earlier install: registering replaces it.
writeFileSync(
	join(codexDir, "hooks.json"),
	`${JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo user-hook" }] }, { hooks: [{ type: "command", command: "/old/place/agent-hook.sh codex done" }] }] } }, null, 2)}\n`,
);

rmSync(resultFile, { force: true });
// Scratch files an earlier run failed to remove (its "cleanup" check names them)
// would make this run's edit, file-ops, search and git checks fail as well.
// The "cleanup" check expects no samples/smoke-* entry to be left: they are all
// the test's own (docs/testing.md says so). Anything checked in is kept anyway;
// if git cannot say what is, nothing is removed.
const samplesDir = join(root, "samples");
const listed = spawnSync("git", ["ls-files", "-z", "samples"], { cwd: root, encoding: "utf8" });
let leftovers = [];
if (listed.error || listed.status !== 0) {
	console.log("not removing scratch files left by an earlier run: git could not list the checked-in samples");
} else if (existsSync(samplesDir)) {
	const tracked = new Set(
		listed.stdout
			.split("\0")
			.map((path) => path.split("/")[1])
			.filter(Boolean),
	);
	leftovers = readdirSync(samplesDir).filter((name) => name.startsWith("smoke-") && !tracked.has(name));
}
if (leftovers.length > 0) {
	console.log(`removing scratch files left by an earlier run: ${leftovers.join(", ")}`);
	for (const name of leftovers) rmSync(join(samplesDir, name), { recursive: true, force: true });
}
// Screenshots of key screens (macOS): look at them after a change to the UI.
const shotsDir = join(root, "smoke-shots");
rmSync(shotsDir, { recursive: true, force: true });
mkdirSync(shotsDir, { recursive: true });
const child = spawn(launcher, [], {
	cwd: dirname(launcher),
	stdio: "inherit",
	env: {
		...process.env,
		// As when verTerm is started from inside Claude Code: its shells must not inherit this.
		CLAUDE_CODE_CHILD_SESSION: "verterm-smoke-marker",
		CLAUDECODE: "1",
		VERTERM_SMOKE: "1",
		VERTERM_SMOKE_OUT: resultFile,
		VERTERM_SMOKE_SHOTS: shotsDir,
		VERTERM_WORKSPACE: samplesDir,
		CLAUDE_CONFIG_DIR: claudeDir,
		CODEX_HOME: codexDir,
		VERTERM_SMOKE_TRANSCRIPTS: transcripts,
		VERTERM_SMOKE_OUTSIDE: outside,
	},
});
let exited = false;
child.on("exit", () => {
	exited = true;
});

const started = Date.now();
const complete = () => existsSync(resultFile) && statSync(resultFile).size > 0;
while (!complete() && Date.now() - started < TIMEOUT_MS) {
	// Keep waiting briefly after exit: the result is written just before quitting.
	if (exited && Date.now() - started > 5000) {
		await new Promise((done) => setTimeout(done, 1000));
		break;
	}
	await new Promise((done) => setTimeout(done, 500));
}

if (!exited) {
	await new Promise((done) => setTimeout(done, 1500));
	if (!exited) {
		if (isWindows) spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"]);
		else child.kill("SIGTERM");
	}
}

if (!complete()) {
	console.error("✗ the app produced no smoke result (it did not start, or the webview never loaded)");
	process.exit(1);
}

const report = JSON.parse(readFileSync(resultFile, "utf8"));
console.log(`\nverTerm smoke test — ${report.platform}, pty backend: ${report.ptyBackend}`);
for (const check of report.checks) {
	console.log(`  ${check.ok ? "✓" : "✗"} ${check.name.padEnd(11)} ${check.detail}`);
}
const shots = existsSync(shotsDir) ? readdirSync(shotsDir).filter((name) => name.endsWith(".png")).sort() : [];
if (shots.length) {
	console.log(`\nscreenshots (open them to check the screens by eye):`);
	for (const name of shots) console.log(`  ${join(shotsDir, name)}`);
}
console.log(report.ok ? "\nPASS" : "\nFAIL");
process.exit(report.ok ? 0 : 1);
