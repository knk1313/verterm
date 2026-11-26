// Claude Code's own settings file (~/.claude/settings.json). Green edits it
// only on the user's request, to register its status line and hook scripts.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const CLAUDE_HOME = join(homedir(), ".claude");
const CLAUDE_SETTINGS = join(CLAUDE_HOME, "settings.json");

/** The settings as a plain object ({} if there is no file), or null if they cannot be understood. */
export async function readClaudeSettings(): Promise<Record<string, unknown> | null> {
	const text = await readFile(CLAUDE_SETTINGS, "utf8").catch(() => "{}");
	try {
		const parsed = JSON.parse(text) as unknown;
		return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
	} catch {
		return null; // not plain JSON: leave it to the user
	}
}

export async function writeClaudeSettings(settings: Record<string, unknown>) {
	await mkdir(CLAUDE_HOME, { recursive: true });
	await writeFile(CLAUDE_SETTINGS, `${JSON.stringify(settings, null, 2)}\n`);
}
