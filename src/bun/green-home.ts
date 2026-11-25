// ~/.green: where Green keeps its configuration, remembered state and the
// scripts it hands to other tools.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const GREEN_HOME = join(homedir(), ".green");

/** Write an executable script into ~/.green unless it is already there unchanged. Throws on failure. */
export async function installScript(path: string, script: string) {
	await mkdir(GREEN_HOME, { recursive: true });
	if ((await readFile(path, "utf8").catch(() => "")) !== script) await writeFile(path, script, { mode: 0o755 });
}
