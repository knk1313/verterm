// ~/.verterm: where verTerm keeps its configuration, remembered state and the
// scripts it hands to other tools.

import { cpSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const VERTERM_HOME = join(homedir(), ".verterm");

/** Where the app kept the same files while it was called Green. Read once, by migrateLegacyHome, and never written. */
export const LEGACY_HOME = join(homedir(), ".green");

/** Write an executable script (into ~/.verterm) unless it is already there unchanged. Throws on failure. */
export async function installScript(path: string, script: string) {
	await mkdir(dirname(path), { recursive: true });
	if ((await readFile(path, "utf8").catch(() => "")) !== script) await writeFile(path, script, { mode: 0o755 });
}

/**
 * Carry the files of the old name (~/.green) over to ~/.verterm, once: only
 * when ~/.verterm does not exist yet. The old folder is copied, not moved, so
 * an older build still finds its files. Must run before anything reads or
 * writes ~/.verterm (the log included). Returns true if it copied.
 */
export function migrateLegacyHome(from = LEGACY_HOME, to = VERTERM_HOME): boolean {
	if (existsSync(to) || !existsSync(from)) return false;
	// Copy next to the target and rename it into place, so a copy cut short
	// leaves no half-filled ~/.verterm behind (the next launch tries again).
	const temp = `${to}.migrating-${process.pid}`;
	try {
		cpSync(from, temp, { recursive: true, preserveTimestamps: true });
		renameLegacyTheme(join(temp, "config.json"));
		renameSync(temp, to);
		return true;
	} catch (error) {
		rmSync(temp, { recursive: true, force: true });
		console.error(`[verterm] could not copy ${from} to ${to}:`, error);
		return false;
	}
}

/**
 * The default theme was called "green". config.json only holds differences
 * from the defaults, so it names it only when written by hand; point such a
 * value at the renamed theme. Anything unreadable is left as it is.
 */
function renameLegacyTheme(path: string) {
	try {
		const config = JSON.parse(readFileSync(path, "utf8")) as { theme?: { preset?: unknown } } | null;
		if (config?.theme?.preset !== "green") return;
		config.theme.preset = "verterm";
		writeFileSync(path, `${JSON.stringify(config, null, "\t")}\n`);
	} catch {
		// No config.json, or not JSON: settings.ts reports it at launch.
	}
}
