// Claude Code's own settings file (~/.claude/settings.json). verTerm edits it
// only on the user's request, to register its status line and hook scripts.
//
// The file belongs to another tool, so verTerm never replaces it with a guess:
// a file that exists but cannot be read is left alone, the user's original is
// kept once as settings.json.verterm-backup, and the new content is written to a
// temporary file first and renamed over the old one. When settings.json is a
// symbolic link (dotfiles), the file it points to is updated and the link stays.

import { constants } from "node:fs";
import { copyFile, mkdir, readFile, readlink, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { folderFromShell } from "./path-env";

/** ~/.claude: where Claude Code keeps its files unless CLAUDE_CONFIG_DIR says otherwise (see claudeHome). */
export const CLAUDE_HOME = join(homedir(), ".claude");

/**
 * Where Claude Code keeps its settings and session logs: $CLAUDE_CONFIG_DIR
 * (this app's, else the one the user's shell sets, which is what a Claude Code
 * started in a verTerm terminal sees), else ~/.claude. With the variable set,
 * Claude Code reads nothing from ~/.claude: hooks registered there never ran.
 */
export async function claudeHome(): Promise<string> {
	const own = process.env.CLAUDE_CONFIG_DIR;
	if (own && isAbsolute(own)) return own;
	return (await folderFromShell("CLAUDE_CONFIG_DIR")) ?? CLAUDE_HOME;
}

/** Claude Code's own settings file. */
export const claudeSettingsFile = async () => join(await claudeHome(), "settings.json");

const errorCode = (error: unknown) => (error as { code?: unknown } | null)?.code;

/** The settings as a plain object ({} if there is no file), or null if they cannot be read or understood. */
export async function readClaudeSettings(file?: string): Promise<Record<string, unknown> | null> {
	const path = file ?? (await claudeSettingsFile());
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if (errorCode(error) !== "ENOENT") return null; // there but unreadable: leave it to the user
		text = "{}";
	}
	try {
		const parsed = JSON.parse(text) as unknown;
		return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
	} catch {
		return null; // not plain JSON: leave it to the user
	}
}

/** The file that holds the settings: the target of a symbolic link, else `path` itself. */
async function settingsTarget(path: string): Promise<string> {
	try {
		return await realpath(path);
	} catch {
		// No file yet, or a link whose target does not exist yet.
		const link = await readlink(path).catch(() => null);
		return link === null ? path : resolve(dirname(path), link);
	}
}

export async function writeClaudeSettings(settings: Record<string, unknown>, file?: string) {
	await writeSettingsText(`${JSON.stringify(settings, null, 2)}\n`, file ?? (await claudeSettingsFile()));
}

/**
 * Replace another tool's settings file with `text` the way described at the
 * top of this file (backup once, temporary file and rename, links kept).
 * Also used for Codex's config.toml (see codex-config.ts).
 */
export async function writeSettingsText(text: string, path: string) {
	const target = await settingsTarget(path);
	await mkdir(dirname(path), { recursive: true });
	await mkdir(dirname(target), { recursive: true });
	// The user's original, kept the first time verTerm changes it (never overwritten later).
	await copyFile(target, `${path}.verterm-backup`, constants.COPYFILE_EXCL).catch((error: unknown) => {
		if (errorCode(error) !== "EEXIST" && errorCode(error) !== "ENOENT") throw error;
	});
	const mode = await stat(target).then((info) => info.mode & 0o777, () => undefined);
	const temp = `${target}.verterm-tmp`;
	try {
		await writeFile(temp, text, mode === undefined ? {} : { mode });
		await rename(temp, target);
	} catch (error) {
		await rm(temp, { force: true });
		throw error;
	}
}
