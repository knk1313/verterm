// Where verTerm's configuration and remembered state come from.
//
//   config   : verterm.config.ts (compiled in)  <-  ~/.verterm/config.json (optional, runtime)
//   state    : ~/.verterm/state.json (last opened folder)
//   session  : ~/.verterm/session.json (workspaces, splits, tabs)
//   projects : ~/.verterm/projects.json (each folder's own layout)
//   (terminal text kept between launches: ~/.verterm/scrollback/, see scrollback.ts)
//
// Smoke runs must not touch any of them: the functions that read or write a
// file take `pristine`, except loadSession / saveSession, whose callers
// (src/bun/index.ts) decide, since VERTERM_WORKSPACE also turns them off.

import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import defaults from "../../verterm.config";
import { assignConfig, configOverrides, mergeConfig, sameJson, withoutResume, type VertermConfig, type LayoutState, type SessionState } from "../shared/config";
import { VERTERM_HOME } from "./verterm-home";

const USER_CONFIG = join(VERTERM_HOME, "config.json");
const SESSION_FILE = join(VERTERM_HOME, "session.json");
const PROJECTS_FILE = join(VERTERM_HOME, "projects.json");
/** Layouts are remembered for this many folders (the most recently used). */
const MAX_PROJECTS = 200;

function readJson(path: string): unknown {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		if (existsSync(path)) console.error(`[verterm] ignoring unreadable ${path}:`, error);
		return undefined;
	}
}

/**
 * Replace `path` with `text` without ever leaving it half-written: a crash or
 * a full disk mid-write leaves the previous file in place. Throws on failure.
 */
export function writeFileAtomic(path: string, text: string) {
	const temp = `${path}.${process.pid}.tmp`;
	try {
		writeFileSync(temp, text);
		renameSync(temp, path);
	} catch (error) {
		rmSync(temp, { force: true });
		throw error;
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

/** Why ~/.verterm/config.json was not (fully) used at launch, for the view to show; null if it was. */
let userConfigProblem: string | null = null;
/** Set while config.json holds something the app could not use: the next save keeps a copy first. */
let backupBeforeSave = false;

/** `pristine` (smoke runs) ignores the user's files so results are reproducible. */
export function loadConfig(pristine: boolean): VertermConfig {
	return mergeConfig(defaultConfig(), pristine ? undefined : readUserConfig(USER_CONFIG));
}

export const configProblem = () => userConfigProblem;

/**
 * Keys earlier versions had and this one no longer uses: dropped without a
 * word, since nothing is wrong with the user's file. The next save leaves
 * them out. A section alone ([section]) drops the whole section: the task
 * queue ("queue", with its judge and skills) moved to lca's /queue
 * (local-coding-agent), as the model choice did before it.
 */
const RETIRED_KEYS: ([section: string] | [section: string, key: string])[] = [["queue"]];

/** `raw` without RETIRED_KEYS (a copy; `raw` is left as it is). */
export function withoutRetiredKeys(raw: unknown): unknown {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return raw;
	const out: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
	for (const [section, key] of RETIRED_KEYS) {
		if (key === undefined) {
			delete out[section];
			continue;
		}
		const part = out[section];
		if (part === null || typeof part !== "object" || Array.isArray(part) || !(key in part)) continue;
		const { [key]: _retired, ...rest } = part as Record<string, unknown>;
		out[section] = rest;
	}
	return out;
}

/** The usable part of the user's config.json: only keys the defaults know, with values of their type. */
export function readUserConfig(path: string): unknown {
	if (!existsSync(path)) return undefined;
	const read = readJson(path);
	if (read === undefined) {
		userConfigProblem = `${path} を読めないため、既定の設定で起動しました（設定を保存するときは、元のファイルを別の名前で残します）`;
		backupBeforeSave = true;
		return undefined;
	}
	const raw = withoutRetiredKeys(read);
	const usable = configOverrides(defaults, raw);
	if (!sameJson(mergeConfig(defaultConfig(), usable), mergeConfig(defaultConfig(), raw))) {
		console.error(`[verterm] ignoring unknown keys or values of the wrong type in ${path}`);
		userConfigProblem = `${path} に使えない値があるため、その項目は既定値にしました（設定を保存するときは、元のファイルを別の名前で残します）`;
		backupBeforeSave = true;
	}
	return usable;
}

/** The compiled-in configuration (a fresh copy: the live one is edited in place). */
export const defaultConfig = (): VertermConfig => structuredClone(defaults);

/**
 * Take over settings edited in the app: update `config` in place and, unless
 * `pristine`, remember the differences from the defaults in ~/.verterm/config.json.
 */
export function updateConfig(config: VertermConfig, edited: unknown, pristine: boolean) {
	const overrides = configOverrides(defaults, edited) ?? {};
	assignConfig(config as unknown as Record<string, unknown>, mergeConfig(defaultConfig(), overrides) as unknown as Record<string, unknown>);
	if (pristine) return;
	mkdirSync(VERTERM_HOME, { recursive: true });
	saveUserConfig(USER_CONFIG, overrides);
}

/** Write the overrides, first keeping a copy of a file the app could not fully use (the save drops what it did not understand). */
export function saveUserConfig(path: string, overrides: unknown) {
	if (backupBeforeSave && existsSync(path)) {
		copyFileSync(path, `${path}.broken-${Date.now()}`);
	}
	backupBeforeSave = false;
	writeFileAtomic(path, `${JSON.stringify(overrides, null, "\t")}\n`);
}

/** $VERTERM_WORKSPACE, if set. */
export const workspaceFromEnv = process.env.VERTERM_WORKSPACE || undefined;

/**
 * First existing of: $VERTERM_WORKSPACE, config.workspace, else the home
 * folder. The last folder of the previous run comes back with the saved
 * session (session.restore), not from here: a folder the shell happened to
 * be in last time is a poor default for a fresh window.
 */
export function initialWorkspace(config: VertermConfig): string {
	const expandHome = (path: string | null) => (path?.startsWith("~") ? join(homedir(), path.slice(1)) : path);
	return (
		[workspaceFromEnv, expandHome(config.workspace)]
			.map((candidate) => (candidate ? resolve(candidate) : null))
			.find(isDirectory) ?? homedir()
	);
}

/** The layout saved at the end of the previous run, if it is usable. */
export function loadSession(): SessionState | null {
	const session = readJson(SESSION_FILE) as SessionState | undefined;
	return session?.version === 1 && Array.isArray(session.workspaces) && session.workspaces.length > 0 ? session : null;
}

export function saveSession(session: SessionState) {
	try {
		mkdirSync(VERTERM_HOME, { recursive: true });
		writeFileAtomic(SESSION_FILE, JSON.stringify(session));
	} catch (error) {
		console.error("[verterm] could not save the session:", error);
	}
}

type Projects = Record<string, { layout: LayoutState; savedAt: number }>;
let projects: Projects | null = null;

/**
 * Each folder's own panes and tabs, kept apart from the session: closing a
 * workspace and opening its folder again later brings its layout back.
 * `pristine` (smoke runs) keeps them in memory only.
 */
export function projectLayout(path: string, pristine: boolean): LayoutState | null {
	projects ??= pristine ? {} : ((readJson(PROJECTS_FILE) as Projects | undefined) ?? {});
	return projects[path]?.layout ?? null;
}

export function saveProjectLayouts(workspaces: SessionState["workspaces"], pristine: boolean) {
	projects ??= pristine ? {} : ((readJson(PROJECTS_FILE) as Projects | undefined) ?? {});
	let changed = false;
	const seen = new Set<string>();
	for (const { root, layout } of workspaces) {
		// Two workspaces on one folder: the first (the older one) speaks for it.
		if (seen.has(root)) continue;
		seen.add(root);
		const kept = withoutResume(layout);
		if (sameJson(projects[root]?.layout, kept)) continue;
		projects[root] = { layout: kept, savedAt: Date.now() };
		changed = true;
	}
	if (!changed) return;
	const newest = Object.entries(projects).sort((a, b) => b[1].savedAt - a[1].savedAt).slice(0, MAX_PROJECTS);
	projects = Object.fromEntries(newest);
	if (pristine) return;
	try {
		mkdirSync(VERTERM_HOME, { recursive: true });
		writeFileAtomic(PROJECTS_FILE, JSON.stringify(projects));
	} catch (error) {
		console.error("[verterm] could not save the project layouts:", error);
	}
}
