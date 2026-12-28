// Lets a coding agent tell verTerm what it is doing, through the agent's own
// hooks: "working", "waiting for you", "finished its turn". A hook runs
// ~/.verterm/agent-hook.sh, which prints one escape sequence to the terminal the
// agent runs in (OSC 7777, see osc.ts). verTerm reads it from the terminal's
// output like any other sequence, so no port, token or file is involved, and
// outside verTerm the sequence is simply ignored by the terminal.
//
// Claude Code: hooks in ~/.claude/settings.json.
// Codex CLI: hooks in $CODEX_HOME/hooks.json (Codex 0.124.0 or later; Codex
// runs them only after the user trusts them in its /hooks screen), and its
// `notify` command in $CODEX_HOME/config.toml (turn finished only, but needs
// no trust). Codex reports nothing else: see docs/features.md.
// OpenCode (and lca, built on it): a plugin file, verterm.js, in OpenCode's
// global plugins folder (see OPENCODE_PLUGIN).
//
// POSIX only: the script is a shell script and writes to a terminal device.
// On Windows nothing is installed or registered (see docs/platforms.md).

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { claudeSettingsFile, readClaudeSettings, writeClaudeSettings, writeSettingsText } from "./claude-code";
import { codexHome, isArgv, parseToml, readText, setTopLevelList } from "./codex-config";
import { folderFromShell } from "./path-env";
import { VERTERM_HOME, installScript, runsScript } from "./verterm-home";

const HOOK = join(VERTERM_HOME, "agent-hook.sh");
const HOOK_COMMAND = "~/.verterm/agent-hook.sh";

const HOOK_SCRIPT = `#!/bin/sh
# Written by verTerm. Usage: agent-hook.sh <agent> <start|running|waiting|done|exit>
#   or, as Codex's notify command: agent-hook.sh codex notify [command...] <json>
# Tells the verTerm terminal this agent runs in what the agent is doing.
# Never fails, and prints nothing to stdout (hooks treat output as data).
# For Claude Code it also passes on the session transcript's path, taken from
# the hook's JSON on stdin, so verTerm can show what the agent asks or last said.
# For Claude Code and Codex it passes on the session id (from the same JSON, or
# the thread id of Codex's notify), so verTerm can resume the conversation after
# a restart. A subagent's hook (its JSON names an agent_id) passes none.
agent=$1
state=$2
transcript=
session=
notify=
# The first "<key>": "<id>" in the JSON $2, as one word. Top-level keys come before a tool's
# input or output in the hooks' JSON, and a later match may be theirs.
first_id() {
	printf '%s\\n' "$2" | tr ',{}' '\\n\\n\\n' | sed -n 's/^[[:space:]]*"'"$1"'"[[:space:]]*:[[:space:]]*"\\([A-Za-z0-9-]*\\)"[[:space:]]*$/\\1/p' 2>/dev/null | head -n 1
}
if [ "$state" = notify ]; then
	# Codex's notify: its JSON comes last. Any arguments before it are the notify
	# command the user had before verTerm's, called below the way Codex would.
	notify=1
	shift 2
	payload=
	for payload; do :; done
	case $payload in
	*'"type":"agent-turn-complete"'*) state=done ;;
	*) state= ;;
	esac
	session=$(first_id thread-id "$payload")
elif { [ "$agent" = claude ] || [ "$agent" = codex ]; } && [ ! -t 0 ]; then
	# For Codex this also takes the whole JSON, so that Codex's write to stdin completes.
	input=$(cat 2>/dev/null)
	[ "$agent" = claude ] && transcript=$(printf '%s\\n' "$input" | sed -n 's/.*"transcript_path"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' 2>/dev/null | head -n 1)
	# A subagent's hook (it names an agent_id) speaks for the subagent, not the conversation to resume.
	# Whatever its value looks like: the key is enough.
	printf '%s\\n' "$input" | tr ',{}' '\\n\\n\\n' | grep -q '^[[:space:]]*"agent_id"[[:space:]]*:' 2>/dev/null || session=$(first_id session_id "$input")
	# Opened, but nothing said yet: it has no record, and could not be resumed.
	[ "$state" = start ] && [ ! -s "$transcript" ] && session=
fi
tty=/dev/tty
if ! (: > /dev/tty) 2>/dev/null; then
	tty=
	# No terminal of its own: Codex starts its hooks in a new session. The
	# agent's terminal is the one of the nearest ancestor that has a terminal.
	# VERTERM_OWN_TTY (OpenCode's plugin) asks for its own terminal only.
	pid=$PPID
	[ -n "$VERTERM_OWN_TTY" ] && pid=
	hops=0
	while [ "$hops" -lt 20 ] && [ -n "$pid" ] && [ "$pid" -gt 1 ] 2>/dev/null; do
		name=$(ps -o tty= -p "$pid" 2>/dev/null | tr -d ' ')
		case $name in
		'' | '?' | '??' | *[!A-Za-z0-9/]*) pid=$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ') ;;
		*) [ -c "/dev/$name" ] && tty=/dev/$name; break ;;
		esac
		hops=$((hops + 1))
	done
fi
if [ -n "$state" ] && [ -n "$tty" ]; then
	if [ -n "$session" ] && [ "$state" != exit ]; then
		{ printf '\\033]7777;verterm-session;%s;%s\\007' "$agent" "$session" > "$tty"; } 2>/dev/null
	fi
	{ printf '\\033]7777;verterm-agent;%s;%s;%s\\007' "$agent" "$state" "$transcript" > "$tty"; } 2>/dev/null
fi
if [ -n "$notify" ] && [ "$#" -gt 1 ]; then
	exec "$@"
fi
exit 0
`;

/**
 * Claude Code hook events and the state each one means. A turn ends in one of
 * three: Stop comes only when Claude finished its reply, not when the user
 * stopped it or refused a permission (Interrupt, Claude Code 2.1.335 or later)
 * nor on an API error (StopFailure). Claude Code ignores an event it does not know.
 */
const CLAUDE_EVENTS: [event: string, state: string][] = [
	["SessionStart", "start"], // opened, resumed, or cleared: which conversation it is; the agent's state stays as it was
	["UserPromptSubmit", "running"],
	["PostToolUse", "running"], // back to work after a permission prompt
	["PostToolBatch", "running"], // the same when the allowed tool failed (no PostToolUse then): it runs before each next request to the model
	["Notification", "waiting"],
	["Stop", "done"],
	["Interrupt", "done"],
	["StopFailure", "done"],
	["SessionEnd", "exit"],
];

/**
 * Codex hook events (https://learn.chatgpt.com/docs/hooks), the state each one
 * means, and whether Codex may run it without waiting for it ("async": the
 * frequent PostToolUse, and PermissionRequest, whose prompt should not wait).
 * Codex runs "async" hooks of any event but SessionEnd in the background
 * (codex-rs/hooks/src/engine/discovery.rs); a Codex that does not know the
 * field ignores it (no deny_unknown_fields) and runs the hook in turn.
 * PermissionRequest runs only for actions that need approval; no event says
 * the approval was answered, so the next PostToolUse (or Stop) ends "waiting".
 */
const CODEX_EVENTS: [event: string, state: string, async: boolean][] = [
	["UserPromptSubmit", "running", false],
	["PostToolUse", "running", true],
	["PermissionRequest", "waiting", true],
	["Stop", "done", false],
	["SessionEnd", "exit", false],
];

/** Put the hook script in ~/.verterm (it does nothing until an agent is told to call it). */
export async function installAgentHook(path = HOOK) {
	if (process.platform === "win32") return;
	try {
		await installScript(path, HOOK_SCRIPT);
	} catch (error) {
		console.error("[verterm] could not write the agent hook script:", error);
	}
}

type HookEntry = { matcher?: string; hooks?: { type?: string; command?: string; async?: boolean; timeout?: number }[] };

/** Does `entry` run the script (`script`: as a hook names it)? */
const isOurs = (entry: HookEntry, script: string) => Array.isArray(entry?.hooks) && entry.hooks.some((hook) => runsScript(hook?.command, script));
/**
 * A hook that runs a copy of the script somewhere other than `script`: left
 * over from an earlier install (the script moved), it no longer reports. It
 * counts as not registered, and registering replaces it.
 */
const isStale = (command: unknown, script: string) =>
	typeof command === "string" && /agent-hook\.sh['"]? (claude|codex) /.test(command) && !runsScript(command, script);

/** True if Claude Code's settings already call the hook for every event. */
export async function claudeHooksRegistered(): Promise<boolean> {
	return hooksRegisteredIn(await readClaudeSettings());
}

/** claudeReports, for `settings` as read. */
export const reportsTurns = (settings: Record<string, unknown> | null) => hooksRegisteredIn(settings, ["UserPromptSubmit", "Notification", "Stop", "SessionEnd"]);

/** True if Claude Code's settings call the hook when a turn starts and ends and when it asks (registered, if perhaps by a version with fewer events). */
export async function claudeReports(): Promise<boolean> {
	return reportsTurns(await readClaudeSettings());
}

/** True if `settings` (Claude Code's, or Codex's hooks.json, as read) call the hook for every event. */
export function hooksRegisteredIn(settings: Record<string, unknown> | null, events: string[] = CLAUDE_EVENTS.map(([event]) => event), script = HOOK_COMMAND): boolean {
	const hooks = settings?.hooks as Record<string, HookEntry[]> | undefined;
	return events.every((event) => Array.isArray(hooks?.[event]) && hooks[event]!.some((entry) => isOurs(entry, script)));
}

/**
 * Add the hook to Claude Code's settings, on the user's request (a button in
 * the settings). Existing hooks are kept; ours is appended to each event.
 * Throws an Error with a user-facing message.
 */
export async function enableClaudeHooks(): Promise<void> {
	if (process.platform === "win32") throw new Error("Windows では未対応です");
	await installAgentHook();
	const settings = await readClaudeSettings();
	if (!settings) throw new Error(`${await claudeSettingsFile()} を読み取れません。手で登録してください`);
	if (addClaudeHooks(settings)) await writeClaudeSettings(settings);
}

/** Add the hook to `settings` in place (see enableClaudeHooks). True if anything changed. */
export function addClaudeHooks(settings: Record<string, unknown>): boolean {
	return addHooks(settings, "~/.claude/settings.json", HOOK_COMMAND, CLAUDE_EVENTS.map(([event, state]) => [event, { type: "command", command: `${HOOK_COMMAND} claude ${state}` }]));
}

/**
 * Append `handler` to each event's hooks in `settings`, unless ours (running
 * `script`) is there already. Stale hooks (see isStale) are taken out first.
 * True if anything changed.
 */
function addHooks(settings: Record<string, unknown>, file: string, script: string, handlers: [event: string, handler: NonNullable<HookEntry["hooks"]>[number]][]): boolean {
	const current = settings.hooks;
	if (current !== undefined && (current === null || typeof current !== "object" || Array.isArray(current))) {
		throw new Error(`${file} の hooks が想定と違う形です。手で登録してください`);
	}
	const hooks = (current ?? {}) as Record<string, HookEntry[]>;
	let changed = false;
	for (const [event, handler] of handlers) {
		if (hooks[event] !== undefined && !Array.isArray(hooks[event])) throw new Error(`${file} の hooks.${event} が想定と違う形です。手で登録してください`);
		const entries = (hooks[event] ?? []).flatMap((entry): HookEntry[] => {
			if (!Array.isArray(entry?.hooks) || !entry.hooks.some((hook) => isStale(hook?.command, script))) return [entry];
			changed = true;
			const kept = entry.hooks.filter((hook) => !isStale(hook?.command, script));
			return kept.length > 0 ? [{ ...entry, hooks: kept }] : [];
		});
		if (changed) hooks[event] = entries;
		if (entries.some((entry) => isOurs(entry, script))) continue;
		hooks[event] = [...entries, { hooks: [handler] }];
		changed = true;
	}
	if (changed) settings.hooks = hooks;
	return changed;
}

/** Where Codex's settings live, and how the script is named in them. */
export interface CodexTarget {
	/** $CODEX_HOME. */
	home: string;
	/** The script as a hook names it (run through a shell: "~" works). */
	hookCommand: string;
	/** The script's absolute path, for `notify` (run directly: no "~"). */
	hookPath: string;
}

const defaultCodexTarget = async (): Promise<CodexTarget> => ({ home: await codexHome(), hookCommand: HOOK_COMMAND, hookPath: HOOK });

/** True if `notify` (Codex's, as read) runs a copy of the script, wherever it is. */
const isHookNotify = (notify: unknown): notify is string[] => isArgv(notify) && notify.length >= 3 && notify[0]!.endsWith("/agent-hook.sh") && notify[1] === "codex" && notify[2] === "notify";
/** True if `notify` runs the script at `hookPath`. */
const isOurNotify = (notify: unknown, hookPath: string) => isHookNotify(notify) && notify[0] === hookPath;

/** True if Codex's hooks.json calls the hook for every event and config.toml's notify runs it. */
export async function codexHooksRegistered(target?: CodexTarget): Promise<boolean> {
	const { home, hookCommand, hookPath } = target ?? (await defaultCodexTarget());
	const hooks = await readClaudeSettings(join(home, "hooks.json"));
	const config = await readText(join(home, "config.toml"));
	const parsed = config === null ? null : parseToml(config);
	return hooksRegisteredIn(hooks, CODEX_EVENTS.map(([event]) => event), hookCommand) && isOurNotify(parsed?.notify, hookPath);
}

/**
 * Register the script with Codex, on the user's request (a button in the
 * settings): a hook for each of CODEX_EVENTS in $CODEX_HOME/hooks.json, and
 * `notify` in $CODEX_HOME/config.toml. Existing hooks are kept; an existing
 * notify command is kept too, as arguments the script calls it with. Both
 * files are checked before either is written. Returns the files written.
 * Throws an Error with a user-facing message.
 */
export async function enableCodexHooks(target?: CodexTarget, install = true): Promise<string[]> {
	if (process.platform === "win32") throw new Error("Windows では未対応です");
	const { home, hookCommand, hookPath } = target ?? (await defaultCodexTarget());
	const hooksFile = join(home, "hooks.json");
	const configFile = join(home, "config.toml");
	const hooks = await readClaudeSettings(hooksFile);
	if (!hooks) throw new Error(`${hooksFile} を読み取れません。手で登録してください`);
	const config = await readText(configFile);
	const parsed = config === null ? null : parseToml(config);
	if (config === null || !parsed) throw new Error(`${configFile} を読み取れません。手で登録してください`);
	// Hooks written in config.toml itself ([[hooks.Stop]]...; [hooks.state] only
	// records which hooks the user trusts): Codex warns when one file has both forms.
	const inline = parsed.hooks && typeof parsed.hooks === "object" ? Object.keys(parsed.hooks).filter((key) => key !== "state") : [];
	if (inline.length > 0) throw new Error(`${configFile} にフックが書かれています。hooks.json と混ざらないよう、手で登録してください`);
	const notify = parsed.notify;
	if (notify !== undefined && !isArgv(notify)) throw new Error(`${configFile} の notify が想定と違う形です。手で登録してください`);

	const handlers = CODEX_EVENTS.map(([event, state, async]): [string, NonNullable<HookEntry["hooks"]>[number]] => [
		event,
		{ type: "command", command: `${hookCommand} codex ${state}`, ...(async ? { async: true } : {}), timeout: event === "SessionEnd" ? 3 : 10 },
	]);
	const hooksChanged = addHooks(hooks, hooksFile, hookCommand, handlers);
	// A copy of the script left elsewhere by an earlier install is replaced; the command it wrapped is kept.
	const previousNotify = isHookNotify(notify) ? notify.slice(3) : (notify ?? []);
	const nextConfig = isOurNotify(notify, hookPath)
		? null
		: setTopLevelList(
				config,
				"notify",
				[hookPath, "codex", "notify", ...previousNotify],
				"verTerm: shows in its sidebar that Codex finished a turn. Any notify\ncommand set before follows the script's own arguments and still runs.",
			);
	if (install) await installAgentHook(hookPath);
	const written: string[] = [];
	if (hooksChanged) {
		await writeClaudeSettings(hooks, hooksFile);
		written.push(hooksFile);
	}
	if (nextConfig !== null) {
		await writeSettingsText(nextConfig, configFile);
		written.push(configFile);
	}
	return written;
}

/**
 * The OpenCode plugin verTerm puts in OpenCode's global plugins folder (OpenCode
 * 2.x loads every file there). It follows OpenCode's own events and runs the
 * hook script with "opencode" ("lca" when lca started OpenCode) and the state.
 *
 * Event names and the plugin's shape ({ id, setup }, which is all that
 * Plugin.define from @opencode/plugin returns) are from @opencode/plugin and
 * @opencode/client 2.4.3. A plugin runs in OpenCode's server, not in its screen.
 * `opencode --standalone` (which lca uses) starts that server as a child of the
 * screen, in its terminal, so the script finds that terminal. Plain `opencode`
 * connects to a background service shared by every screen: the script finds no
 * terminal there and reports nothing (docs/features.md).
 *
 * The state covers every session of that server: subagents run sessions of
 * their own, so "done" waits until none is running, and "waiting" lasts while
 * any of them waits for a permission or a form.
 */
const OPENCODE_PLUGIN = `// Written by verTerm (設定 > エージェント > OpenCode の状態). Delete this file to stop.
// Tells the verTerm terminal OpenCode runs in what it is doing ("working",
// "waiting for you", "finished"), through ~/.verterm/agent-hook.sh. Outside
// verTerm the script prints nothing anyone sees.
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

const HOOK = join(homedir(), ".verterm", "agent-hook.sh");
// lca passes LCA_CONFIG_DIR to the OpenCode it starts.
const AGENT = process.env.LCA_CONFIG_DIR ? "lca" : "opencode";
const ENDS = ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"];
const ASKS = { "permission.asked": true, "form.created": true, "permission.replied": false, "form.replied": false };

// One report at a time, in order: two changes in quick succession (asked, then
// replied) must not reach the terminal the other way round.
let queue = Promise.resolve();
function report(state) {
	queue = queue.then(
		() =>
			new Promise((done) => {
				try {
					// VERTERM_OWN_TTY: report only to OpenCode's own terminal. A server with
					// none (the shared background one) must not report every session's state
					// to whichever pane an ancestor of it runs in.
					const child = spawn(HOOK, [AGENT, state], { stdio: "ignore", env: { ...process.env, VERTERM_OWN_TTY: "1" } });
					child.on("error", done);
					child.on("exit", done);
					child.unref();
				} catch {
					done();
				}
			}),
	);
}

export default {
	id: "verterm.agent-state",
	setup(ctx) {
		const running = new Set();
		const asking = new Set();
		let last = null;
		const controller = new AbortController();
		const types = ["session.execution.started", ...ENDS, ...Object.keys(ASKS)];
		(async () => {
			for await (const event of ctx.event.subscribe({ types, signal: controller.signal })) {
				const session = event?.data?.sessionID;
				if (typeof session !== "string") continue;
				if (event.type === "session.execution.started") running.add(session);
				else if (ENDS.includes(event.type)) {
					running.delete(session);
					asking.delete(session);
				} else if (ASKS[event.type]) asking.add(session);
				else asking.delete(session);
				const state = asking.size > 0 ? "waiting" : running.size > 0 ? "running" : "done";
				if (state !== last) report((last = state));
			}
		})().catch(() => {});
		return () => {
			controller.abort();
			if (last !== null) report("exit");
		};
	},
};
`;

/** OpenCode's global plugins folder: $XDG_CONFIG_HOME/opencode/plugins (this app's, else the user's shell's), else ~/.config/opencode/plugins. */
export async function opencodePluginsDir(): Promise<string> {
	const own = process.env.XDG_CONFIG_HOME;
	const config = own && isAbsolute(own) ? own : ((await folderFromShell("XDG_CONFIG_HOME")) ?? join(homedir(), ".config"));
	return join(config, "opencode", "plugins");
}

/** The plugin's file in `dir` (OpenCode's plugins folder). */
const opencodePluginFile = (dir: string) => join(dir, "verterm.js");

/** True if OpenCode's plugins folder has this version of the plugin (an older one counts as not registered). */
export async function opencodePluginRegistered(dir?: string): Promise<boolean> {
	const file = opencodePluginFile(dir ?? (await opencodePluginsDir()));
	return (await readFile(file, "utf8").catch(() => null)) === OPENCODE_PLUGIN;
}

/**
 * Put the plugin in OpenCode's plugins folder, on the user's request (a button
 * in the settings). It is verTerm's own file, so it is written whole; nothing
 * of OpenCode's is changed. Returns the file. Throws an Error with a user-facing message.
 */
export async function enableOpencodePlugin(dir?: string, install = true): Promise<string> {
	if (process.platform === "win32") throw new Error("Windows では未対応です");
	const file = opencodePluginFile(dir ?? (await opencodePluginsDir()));
	if (install) await installAgentHook();
	try {
		await installScript(file, OPENCODE_PLUGIN, 0o644);
	} catch {
		throw new Error(`${file} に書き込めません`);
	}
	return file;
}

