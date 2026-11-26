// An app opened from Finder or the Dock gets the system's bare PATH
// (/usr/bin:/bin:...), not the one a terminal has, so tools installed with
// Homebrew or into the home folder (gh, git from Homebrew, node) are "not
// installed" as far as the app can tell. Add the usual places.
//
// Windows: GUI apps inherit the user's PATH, nothing to do.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

const USUAL = ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", join(homedir(), ".local", "bin"), join(homedir(), "bin")];

/** Extend this process's PATH (inherited by everything it starts, shells included). */
export function extendPath() {
	if (process.platform === "win32") return;
	const current = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
	const missing = USUAL.filter((dir) => !current.includes(dir) && existsSync(dir));
	// Appended: whatever the user's environment already resolves keeps winning.
	if (missing.length > 0) process.env.PATH = [...current, ...missing].join(delimiter);
}
