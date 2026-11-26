// Lets a coding agent tell verTerm what it is doing, through the agent's own
// hooks: "working", "waiting for you", "finished its turn". A hook runs
// ~/.verterm/agent-hook.sh, which prints one escape sequence to the terminal the
// agent runs in (OSC 7777, see osc.ts). verTerm reads it from the terminal's
// output like any other sequence, so no port, token or file is involved, and
// outside verTerm the sequence is simply ignored by the terminal.
//
// POSIX only: the script is a shell script and writes to /dev/tty.

import { join } from "node:path";
import { readClaudeSettings, writeClaudeSettings } from "./claude-code";
import { VERTERM_HOME, installScript } from "./verterm-home";

const HOOK = join(VERTERM_HOME, "agent-hook.sh");
const HOOK_COMMAND = "~/.verterm/agent-hook.sh";

const HOOK_SCRIPT = `#!/bin/sh
# Written by verTerm. Usage: agent-hook.sh <agent> <running|waiting|done|exit>
# Tells the verTerm terminal this agent runs in what the agent is doing.
# Never fails and never prints to stdout (hooks treat output as data).
# For Claude Code it also passes on the session transcript's path, taken from
# the hook's JSON on stdin, so verTerm can show what the agent asks or last said.
transcript=
if [ "$1" = claude ] && [ ! -t 0 ]; then
	transcript=$(sed -n 's/.*"transcript_path"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' 2>/dev/null | head -n 1)
fi
{ printf '\\033]7777;verterm-agent;%s;%s;%s\\007' "$1" "$2" "$transcript" > /dev/tty; } 2>/dev/null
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

/** Put the hook script in ~/.verterm (it does nothing until an agent is told to call it). */
export async function installAgentHook() {
	if (process.platform === "win32") return;
	try {
		await installScript(HOOK, HOOK_SCRIPT);
	} catch (error) {
		console.error("[verterm] could not write the agent hook script:", error);
	}
}

type HookEntry = { matcher?: string; hooks?: { type?: string; command?: string }[] };

// Registered before the app was renamed: ~/.green/agent-hook.sh (the same path
// spelled out from $HOME too). It still works, from the old folder, but counts
// as not registered so the settings offer to register again, which points
// these commands at ~/.verterm in place instead of adding a second hook.
const LEGACY_SCRIPT = "/.green/agent-hook.sh";
const isLegacy = (command: string | undefined) => command?.includes(LEGACY_SCRIPT) ?? false;
const isOurs = (entry: HookEntry) => entry.hooks?.some((hook) => hook.command?.includes("agent-hook.sh") && !isLegacy(hook.command)) ?? false;

/** Point the hooks registered under the old name at the current script. True if anything changed. */
function renameLegacyHooks(entries: HookEntry[]): boolean {
	let changed = false;
	for (const hook of entries.flatMap((entry) => (Array.isArray(entry.hooks) ? entry.hooks : []))) {
		if (typeof hook?.command === "string" && isLegacy(hook.command)) {
			hook.command = hook.command.replaceAll(LEGACY_SCRIPT, "/.verterm/agent-hook.sh");
			changed = true;
		}
	}
	return changed;
}

/** True if Claude Code's settings already call the hook for every event. */
export async function claudeHooksRegistered(): Promise<boolean> {
	return hooksRegisteredIn(await readClaudeSettings());
}

/** True if `settings` (Claude Code's, as read) call the hook for every event. */
export function hooksRegisteredIn(settings: Record<string, unknown> | null): boolean {
	const hooks = settings?.hooks as Record<string, HookEntry[]> | undefined;
	return CLAUDE_EVENTS.every(([event]) => Array.isArray(hooks?.[event]) && hooks[event]!.some(isOurs));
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
	const current = settings.hooks;
	if (current !== undefined && (current === null || typeof current !== "object" || Array.isArray(current))) {
		throw new Error("~/.claude/settings.json の hooks が想定と違う形です。手で登録してください");
	}
	const hooks = (current ?? {}) as Record<string, HookEntry[]>;
	let changed = false;
	for (const [event, state] of CLAUDE_EVENTS) {
		const entries = Array.isArray(hooks[event]) ? hooks[event]! : [];
		if (renameLegacyHooks(entries)) changed = true;
		if (entries.some(isOurs)) continue;
		hooks[event] = [...entries, { hooks: [{ type: "command", command: `${HOOK_COMMAND} claude ${state}` }] }];
		changed = true;
	}
	if (changed) settings.hooks = hooks;
	return changed;
}
