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
//
// POSIX only: the script is a shell script and writes to a terminal device.
// On Windows nothing is installed or registered (see docs/platforms.md).

import { join } from "node:path";
import { readClaudeSettings, writeClaudeSettings, writeSettingsText } from "./claude-code";
import { codexHome, isArgv, parseToml, readText, setTopLevelList } from "./codex-config";
import { VERTERM_HOME, installScript, runsScript } from "./verterm-home";

const HOOK = join(VERTERM_HOME, "agent-hook.sh");
const HOOK_COMMAND = "~/.verterm/agent-hook.sh";

const HOOK_SCRIPT = `#!/bin/sh
# Written by verTerm. Usage: agent-hook.sh <agent> <running|waiting|done|exit>
#   or, as Codex's notify command: agent-hook.sh codex notify [command...] <json>
# Tells the verTerm terminal this agent runs in what the agent is doing.
# Never fails. Prints to stdout only one thing (hooks treat output as data):
# verTerm's answer to a prompt typed into Claude Code, when "直接の入力もモデルを
# 選ぶ" is on (~/.verterm/prompt-judge/on): the prompt is left in a file there,
# verTerm is told through the terminal, and its answer (nothing, or a JSON
# "block" while it switches the model and sends the prompt again) is printed.
# For Claude Code it also passes on the session transcript's path, taken from
# the hook's JSON on stdin, so verTerm can show what the agent asks or last said.
# verTerm's own background Claude Code (the task queue's judge) reports nothing.
[ -n "$VERTERM_NO_AGENT_HOOK" ] && { [ -t 0 ] || cat > /dev/null 2>&1; exit 0; }
agent=$1
state=$2
transcript=
notify=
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
elif [ "$agent" = claude ] && [ ! -t 0 ]; then
	input=$(cat 2>/dev/null)
	transcript=$(printf '%s\\n' "$input" | sed -n 's/.*"transcript_path"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' 2>/dev/null | head -n 1)
elif [ "$agent" = codex ] && [ ! -t 0 ]; then
	cat > /dev/null 2>&1 # take the hook's JSON, so that Codex's write to stdin completes
fi
tty=/dev/tty
if ! { : > /dev/tty; } 2>/dev/null; then
	# No terminal of its own: Codex starts its hooks in a new session. The
	# agent's terminal is the one of the nearest ancestor that has a terminal.
	tty=
	pid=$PPID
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
	{ printf '\\033]7777;verterm-agent;%s;%s;%s\\007' "$agent" "$state" "$transcript" > "$tty"; } 2>/dev/null
	# A prompt went in (not a tool call or an answered permission, which also report "running"):
	# verTerm, typing a prompt itself, knows its Enter was taken.
	case $input in
	*'"hook_event_name":"UserPromptSubmit"'*) { printf '\\033]7777;verterm-turn;%s\\007' "$agent" > "$tty"; } 2>/dev/null ;;
	esac
fi
judge="$HOME/.verterm/prompt-judge"
# Interactive Claude Code only: \`claude -p\` (CLAUDE_CODE_ENTRYPOINT=sdk-cli) has no input box to send again from.
if [ "$agent" = claude ] && [ "$TERM_PROGRAM" = verTerm ] && [ "\${CLAUDE_CODE_ENTRYPOINT:-cli}" = cli ] && [ -n "$tty" ] && [ -f "$judge/on" ]; then
	case $input in
	*'"hook_event_name":"UserPromptSubmit"'*)
		id="$$-$(date +%s)"
		if (umask 077 && printf '%s' "$input" > "$judge/$id.req") 2>/dev/null; then
			# Stopped by Claude Code half-way (Esc, its own time limit): take the request away, so
			# verTerm does not stop and send again a prompt the user already cancelled.
			trap 'rm -f "$judge/$id.req" "$judge/$id.res" 2>/dev/null; exit 0' INT TERM HUP
			{ printf '\\033]7777;verterm-prompt;%s\\007' "$id" > "$tty"; } 2>/dev/null
			# Up to 30 s; without an answer the prompt goes through as it is.
			tries=0
			while [ "$tries" -lt 300 ] && [ ! -f "$judge/$id.res" ]; do
				sleep 0.1
				tries=$((tries + 1))
			done
			[ -f "$judge/$id.res" ] && cat "$judge/$id.res" 2>/dev/null
			rm -f "$judge/$id.req" "$judge/$id.res" 2>/dev/null
		fi
		;;
	esac
fi
if [ -n "$notify" ] && [ "$#" -gt 1 ]; then
	exec "$@"
fi
exit 0
`;

/** Claude Code hook events and the state each one means. */
const CLAUDE_EVENTS: [event: string, state: string][] = [
	["UserPromptSubmit", "running"],
	["PostToolUse", "running"], // back to work after a permission prompt
	["Notification", "waiting"],
	["Stop", "done"],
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
	if (!settings) throw new Error("~/.claude/settings.json を読み取れません。手で登録してください");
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
