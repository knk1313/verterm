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
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const isWindows = process.platform === "win32";
const resultFile = join(root, "smoke-result.json");
const TIMEOUT_MS = 300_000;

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

rmSync(resultFile, { force: true });
const child = spawn(launcher, [], {
	cwd: dirname(launcher),
	stdio: "inherit",
	env: {
		...process.env,
		VERTERM_SMOKE: "1",
		VERTERM_SMOKE_OUT: resultFile,
		VERTERM_WORKSPACE: join(root, "samples"),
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
console.log(report.ok ? "\nPASS" : "\nFAIL");
process.exit(report.ok ? 0 : 1);
