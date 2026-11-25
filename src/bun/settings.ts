// Where Green's configuration and remembered state come from.
//
//   config : green.config.ts (compiled in)  <-  ~/.green/config.json (optional, runtime)
//   state  : ~/.green/state.json (last opened folder)

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import defaults from "../../green.config";
import { assignConfig, configOverrides, mergeConfig, type GreenConfig, type SessionState } from "../shared/config";

const GREEN_HOME = join(homedir(), ".green");
const USER_CONFIG = join(GREEN_HOME, "config.json");
const STATE_FILE = join(GREEN_HOME, "state.json");
const SESSION_FILE = join(GREEN_HOME, "session.json");

function readJson(path: string): unknown {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		if (existsSync(path)) console.error(`[green] ignoring unreadable ${path}:`, error);
		return undefined;
	}
}

export function isDirectory(path: string | null | undefined): path is string {
	if (!path) return false;
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/** `pristine` (smoke runs) ignores the user's files so results are reproducible. */
export function loadConfig(pristine: boolean): GreenConfig {
	return mergeConfig(defaultConfig(), pristine ? undefined : readJson(USER_CONFIG));
}

/** The compiled-in configuration (a fresh copy: the live one is edited in place). */
export const defaultConfig = (): GreenConfig => structuredClone(defaults);

/**
 * Take over settings edited in the app: update `config` in place and, unless
 * `pristine`, remember the differences from the defaults in ~/.green/config.json.
 */
export function updateConfig(config: GreenConfig, edited: unknown, pristine: boolean) {
	const overrides = configOverrides(defaults, edited) ?? {};
	assignConfig(config as unknown as Record<string, unknown>, mergeConfig(defaultConfig(), overrides) as unknown as Record<string, unknown>);
	if (pristine) return;
	mkdirSync(GREEN_HOME, { recursive: true });
	writeFileSync(USER_CONFIG, `${JSON.stringify(overrides, null, "\t")}\n`);
}

/** First existing of: $GREEN_WORKSPACE, config.workspace, last opened folder, home. */
export function initialWorkspace(config: GreenConfig, pristine: boolean): string {
	const state = (pristine ? {} : (readJson(STATE_FILE) ?? {})) as { lastWorkspace?: string };
	const expandHome = (path: string | null) => (path?.startsWith("~") ? join(homedir(), path.slice(1)) : path);
	return (
		[process.env.GREEN_WORKSPACE, expandHome(config.workspace), state.lastWorkspace]
			.map((candidate) => (candidate ? resolve(candidate) : null))
			.find(isDirectory) ?? homedir()
	);
}

export function rememberWorkspace(path: string) {
	try {
		mkdirSync(GREEN_HOME, { recursive: true });
		writeFileSync(STATE_FILE, JSON.stringify({ lastWorkspace: path }, null, 2));
	} catch (error) {
		console.error("[green] could not save state:", error);
	}
}

/** The layout saved at the end of the previous run, if it is usable. */
export function loadSession(): SessionState | null {
	const session = readJson(SESSION_FILE) as SessionState | undefined;
	return session?.version === 1 && Array.isArray(session.workspaces) && session.workspaces.length > 0 ? session : null;
}

export function saveSession(session: SessionState) {
	try {
		mkdirSync(GREEN_HOME, { recursive: true });
		writeFileSync(SESSION_FILE, JSON.stringify(session));
	} catch (error) {
		console.error("[green] could not save the session:", error);
	}
}
