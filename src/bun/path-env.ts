// An app opened from Finder or the Dock gets the system's bare PATH
// (/usr/bin:/bin:...), not the one a terminal has, so tools installed with
// Homebrew, MacTeX or into the home folder (gh, git from Homebrew, node, lualatex) are "not
// installed" as far as the app can tell. Add the usual places.
//
// Windows: GUI apps inherit the user's PATH, nothing to do.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { runCommand } from "./run";

// /Library/TeX/texbin: MacTeX and BasicTeX (lualatex for building .tex files).
const USUAL = ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/Library/TeX/texbin", join(homedir(), ".local", "bin"), join(homedir(), "bin")];

/** Extend this process's PATH (inherited by everything it starts, shells included). */
export function extendPath() {
	if (process.platform === "win32") return;
	const current = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
	const missing = USUAL.filter((dir) => !current.includes(dir) && existsSync(dir));
	// Appended: whatever the user's environment already resolves keeps winning.
	if (missing.length > 0) process.env.PATH = [...current, ...missing].join(delimiter);
}

const fromShell = new Map<string, Promise<string | null>>();

/**
 * An environment variable that names a folder, as the user's shell sets it
 * (an absolute path, else null). An app opened from Finder or the Dock does
 * not get the variables of ~/.zshrc, but the shells it starts (and the agents
 * in them) do. Asked of a login shell, once per name: only an answer is
 * remembered, so a shell that was too slow once (it is given 5 s) is asked
 * again the next time. POSIX only (null on Windows).
 */
export function folderFromShell(name: "CLAUDE_CONFIG_DIR" | "CODEX_HOME" | "XDG_CONFIG_HOME"): Promise<string | null> {
	if (process.platform === "win32") return Promise.resolve(null);
	let found = fromShell.get(name);
	if (!found) {
		found = (async () => {
			const shell = process.env.SHELL || "/bin/sh";
			const marker = "__verterm_shell_variable__";
			const result = await runCommand([shell, "-ilc", `printf '${marker}%s${marker}' "$${name}"`], { timeoutMs: 5000 });
			// No answer (timed out, could not start): forget this try. An unset variable is an answer.
			if (!result.ok) fromShell.delete(name);
			const value = new RegExp(`${marker}(.*?)${marker}`, "s").exec(result.stdout)?.[1];
			return value && isAbsolute(value) ? value : null;
		})();
		fromShell.set(name, found);
	}
	return found;
}
