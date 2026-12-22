#!/usr/bin/env node
// Release build (npm run build): `electrobun build --env=stable`, with the
// macOS app signed.
//
// Without signing, only the launcher carries the linker's signature, which does
// not cover the bundle: `codesign --verify` fails, and macOS can call a
// downloaded copy damaged. electrobun.config.ts turns signing on when
// ELECTROBUN_DEVELOPER_ID is set. The default "-" is an ad-hoc signature: it
// needs no certificate, but macOS still asks the user to confirm a downloaded
// copy. Set the variable to a Developer ID to sign with that.
import { spawnSync } from "node:child_process";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scripts = dirname(fileURLToPath(import.meta.url));
const env = { ...process.env };
if (process.platform === "darwin") {
	env.ELECTROBUN_DEVELOPER_ID ||= "-";
	env.PATH = `${join(scripts, "mac-bin")}${delimiter}${env.PATH}`;
}

const build = spawnSync("npx", ["electrobun", "build", "--env=stable"], {
	cwd: resolve(scripts, ".."),
	stdio: "inherit",
	env,
	shell: process.platform === "win32", // npx is npx.cmd on Windows
});
process.exit(build.status ?? 1);
