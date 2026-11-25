// Lets a coding agent tell Green what it is doing, through the agent's own
// hooks: "working", "waiting for you", "finished its turn". A hook runs
// ~/.green/agent-hook.sh, which prints one escape sequence to the terminal the
// agent runs in (OSC 7777, see osc.ts). Green reads it from the terminal's
// output like any other sequence, so no port, token or file is involved, and
// outside Green the sequence is simply ignored by the terminal.
//
// POSIX only: the script is a shell script and writes to /dev/tty.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const GREEN_HOME = join(homedir(), ".green");
const HOOK = join(GREEN_HOME, "agent-hook.sh");
const HOOK_COMMAND = "~/.green/agent-hook.sh";
const CLAUDE_SETTINGS = join(homedir(), ".claude", "settings.json");

const HOOK_SCRIPT = `#!/bin/sh
# Written by Green. Usage: agent-hook.sh <agent> <running|waiting|done|exit>
# Tells the Green terminal this agent runs in what the agent is doing.
# Never fails and never prints to stdout (hooks treat output as data).
{ printf '\\033]7777;green-agent;%s;%s\\007' "$1" "$2" > /dev/tty; } 2>/dev/null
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

/** Put the hook script in ~/.green (it does nothing until an agent is told to call it). */
export async function installAgentHook() {
	if (process.platform === "win32") return;
	try {
		await mkdir(GREEN_HOME, { recursive: true });
		if ((await readFile(HOOK, "utf8").catch(() => "")) !== HOOK_SCRIPT) await writeFile(HOOK, HOOK_SCRIPT, { mode: 0o755 });
	} catch (error) {
		console.error("[green] could not write the agent hook script:", error);
	}
}

type HookEntry = { matcher?: string; hooks?: { type?: string; command?: string }[] };

async function readClaudeSettings(): Promise<Record<string, unknown> | null> {
	const text = await readFile(CLAUDE_SETTINGS, "utf8").catch(() => "{}");
	try {
		const parsed = JSON.parse(text) as unknown;
		return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

const isOurs = (entry: HookEntry) => entry.hooks?.some((hook) => hook.command?.includes("agent-hook.sh")) ?? false;

/** True if Claude Code's settings already call the hook for every event. */
export async function claudeHooksRegistered(): Promise<boolean> {
	const hooks = (await readClaudeSettings())?.hooks as Record<string, HookEntry[]> | undefined;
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
	const current = settings.hooks;
	if (current !== undefined && (current === null || typeof current !== "object" || Array.isArray(current))) {
		throw new Error("~/.claude/settings.json の hooks が想定と違う形です。手で登録してください");
	}
	const hooks = (current ?? {}) as Record<string, HookEntry[]>;
	let changed = false;
	for (const [event, state] of CLAUDE_EVENTS) {
		const entries = Array.isArray(hooks[event]) ? hooks[event]! : [];
		if (entries.some(isOurs)) continue;
		hooks[event] = [...entries, { hooks: [{ type: "command", command: `${HOOK_COMMAND} claude ${state}` }] }];
		changed = true;
	}
	if (!changed) return;
	settings.hooks = hooks;
	await mkdir(join(homedir(), ".claude"), { recursive: true });
	await writeFile(CLAUDE_SETTINGS, `${JSON.stringify(settings, null, 2)}\n`);
}
