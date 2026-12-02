// ~/.verterm: where verTerm keeps its configuration, remembered state and the
// scripts it hands to other tools.

import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const VERTERM_HOME = join(homedir(), ".verterm");

/** Write an executable script (into ~/.verterm) unless it is already there unchanged. Throws on failure. */
export async function installScript(path: string, script: string, mode = 0o755) {
	await mkdir(dirname(path), { recursive: true });
	if ((await readFile(path, "utf8").catch(() => "")) !== script) await writeFile(path, script, { mode });
}

/**
 * Does `command` (as registered with another tool, run through a shell) run
 * `script` ("~/.verterm/..." as verTerm registers it), whichever way the home
 * folder is spelled? A copy of the script anywhere else is not ours: it is
 * left over from an earlier install, and no longer reports to verTerm.
 */
export function runsScript(command: unknown, script: string): boolean {
	if (typeof command !== "string") return false;
	const spellings = script.startsWith("~/") ? [script, join(homedir(), script.slice(2)), `$HOME/${script.slice(2)}`] : [script];
	return spellings.some((spelling) => command === spelling || command.startsWith(`${spelling} `));
}

/**
 * What earlier versions left in ~/.verterm and nothing reads any more: the
 * folder where the prompt hook left prompts for verTerm to choose a model
 * (with its "on" switch), the status line's per-session copies that
 * confirmed a /model, and the task queue judge's working folder. Model
 * choice and the queue are lca's now (local-coding-agent).
 */
const LEFTOVERS = ["prompt-judge", "claude-status", "judge"];

/** Remove LEFTOVERS from `home` (~/.verterm). Never throws. */
export async function removeLeftovers(home = VERTERM_HOME) {
	for (const name of LEFTOVERS) {
		await rm(join(home, name), { recursive: true, force: true }).catch((error) => console.error(`[verterm] could not remove ${name}:`, error));
	}
}
