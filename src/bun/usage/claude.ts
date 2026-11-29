// Claude Code: the rate limits it passes to its status line command, once the
// user registers verTerm's script for that; until then, token counts from its
// session logs (~/.claude/projects), with no percentage.

import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { UsageMeter, UsageProvider } from "../../shared/config";
import { CLAUDE_HOME, readClaudeSettings, writeClaudeSettings } from "../claude-code";
import { VERTERM_HOME, installScript } from "../verterm-home";
import { DAY, eachJsonLine, HOUR, recentFiles } from "./logs";

/** Where the status line hook (see installClaudeHook) leaves what Claude Code told it. */
const CLAUDE_STATUS = join(VERTERM_HOME, "claude-status.json");
const CLAUDE_HOOK = join(VERTERM_HOME, "claude-statusline.sh");

// Claude Code hands its status line command a JSON document that includes the
// plan's rate limits (documented). This script keeps the latest copy for verTerm
// and prints a short line; no login data is involved. POSIX shells only.
const HOOK_SCRIPT = `#!/bin/sh
# Written by verTerm. Register it in ~/.claude/settings.json:
#   "statusLine": { "type": "command", "command": "~/.verterm/claude-statusline.sh" }
# To keep an existing status line, pass its command as arguments:
#   "command": "~/.verterm/claude-statusline.sh ~/.claude/statusline.sh"
input=$(cat)
dir="$HOME/.verterm"
mkdir -p "$dir"
printf '%s' "$input" > "$dir/claude-status.json.tmp" && mv "$dir/claude-status.json.tmp" "$dir/claude-status.json"
# One copy per session too: verTerm's task queue reads which model a session is on.
session=$(printf '%s' "$input" | tr -d '\\n' | sed -n 's/.*"session_id"[[:space:]]*:[[:space:]]*"\\([A-Za-z0-9-]*\\)".*/\\1/p' | head -n 1)
if [ -n "$session" ]; then
	mkdir -p "$dir/claude-status"
	printf '%s' "$input" > "$dir/claude-status/$session.json.tmp" && mv "$dir/claude-status/$session.json.tmp" "$dir/claude-status/$session.json"
fi
if [ "$#" -gt 0 ]; then
	printf '%s' "$input" | "$@"
	exit
fi
pick() { printf '%s' "$input" | tr -d '\\n ' | sed -n 's/.*"'"$1"'":{[^}]*"used_percentage":\\([0-9.]*\\).*/\\1/p'; }
h5=$(pick five_hour)
d7=$(pick seven_day)
[ -n "$h5$d7" ] && echo "5h \${h5:--}% | 7d \${d7:--}%"
exit 0
`;

/** Put the status line script in ~/.verterm (it does nothing until the user registers it). */
export async function installClaudeHook() {
	if (process.platform === "win32") return;
	try {
		await installScript(CLAUDE_HOOK, HOOK_SCRIPT);
	} catch (error) {
		console.error("[verterm] could not write the Claude status line script:", error);
	}
}

const HOOK_COMMAND = "~/.verterm/claude-statusline.sh";

// Registered before the app was renamed: ~/.green/claude-statusline.sh, which
// writes to ~/.green where nothing reads any more. It counts as not
// registered, so the usage panel offers the button again, and registering
// points the command at ~/.verterm in place (the wrapped command is kept).
const LEGACY_SCRIPT = "/.green/claude-statusline.sh";
const isOurs = (command: unknown): command is string =>
	typeof command === "string" && command.includes("claude-statusline.sh") && !command.includes(LEGACY_SCRIPT);

async function claudeHookRegistered(): Promise<boolean> {
	return statusLineRegisteredIn(await readClaudeSettings());
}

/** True if `settings` (Claude Code's, as read) run the current status line script. */
export function statusLineRegisteredIn(settings: Record<string, unknown> | null): boolean {
	return isOurs((settings?.statusLine as { command?: unknown } | undefined)?.command);
}

/**
 * Register the status line script in Claude Code's own settings, on the
 * user's request (a button in the usage panel). An existing status line
 * command is kept: the script runs it and shows its output unchanged.
 * Returns false if it was registered already. Throws an Error with a
 * user-facing message.
 */
export async function registerClaudeStatusLine(): Promise<boolean> {
	if (process.platform === "win32") throw new Error("Windows では未対応です");
	await installClaudeHook();
	const settings = await readClaudeSettings();
	if (!settings) throw new Error("~/.claude/settings.json を読み取れません。手で登録してください");
	if (!addStatusLine(settings)) return false;
	await writeClaudeSettings(settings);
	return true;
}

/** Register the script in `settings` in place (see registerClaudeStatusLine). False if it was registered already. */
export function addStatusLine(settings: Record<string, unknown>): boolean {
	const existing = settings.statusLine as { type?: unknown; command?: unknown } | undefined;
	if (isOurs(existing?.command)) return false;
	if (existing !== undefined && (existing.type !== "command" || typeof existing.command !== "string")) {
		throw new Error("ステータスラインに別の種類の設定があります。手で登録してください");
	}
	const previous = existing === undefined ? null : String(existing.command);
	const command =
		previous === null
			? HOOK_COMMAND
			: previous.includes(LEGACY_SCRIPT)
				? previous.replaceAll(LEGACY_SCRIPT, "/.verterm/claude-statusline.sh")
				: `${HOOK_COMMAND} ${previous}`;
	settings.statusLine = { ...existing, type: "command", command };
	return true;
}

interface ClaudeWindow {
	used_percentage?: number;
	resets_at?: number | string;
}

/** The plan's limits as last reported by Claude Code, or null if the hook is not set up. */
async function claudeLimits(now: number): Promise<UsageMeter[] | null> {
	const text = await readFile(CLAUDE_STATUS, "utf8").catch(() => null);
	if (text === null) return null;
	const stale = now - ((await stat(CLAUDE_STATUS).catch(() => null))?.mtimeMs ?? 0) > 5 * HOUR;
	let limits: Record<string, ClaudeWindow> | undefined;
	try {
		limits = (JSON.parse(text) as { rate_limits?: Record<string, ClaudeWindow> }).rate_limits;
	} catch {
		return null;
	}
	if (!limits) return null;
	const windows: [string, string][] = [
		["five_hour", "5時間"],
		["seven_day", "7日"],
	];
	const meters = windows.flatMap(([key, label]): UsageMeter[] => {
		const window = limits[key];
		if (typeof window?.used_percentage !== "number") return [];
		// Seconds since the epoch in the documented form; tolerate milliseconds and ISO text.
		const raw = window.resets_at;
		const at = typeof raw === "string" ? Date.parse(raw) : typeof raw === "number" ? (raw < 1e11 ? raw * 1000 : raw) : Number.NaN;
		const resetsAt = Number.isFinite(at) ? at : null;
		// The file is only rewritten while Claude Code runs. A window whose
		// reset time has passed is unknown, not 0%: leave it out (with none
		// left, the caller falls back to the token counts).
		if (resetsAt === null ? stale : resetsAt <= now) return [];
		const used = window.used_percentage;
		return [{ label, usedPercent: used, detail: `${Math.round(used)}%`, resetsAt }];
	});
	return meters.length > 0 ? meters : null;
}

/** 1234567 -> "1.2M" */
const compact = (tokens: number) =>
	tokens >= 1e9 ? `${(tokens / 1e9).toFixed(1)}B` : tokens >= 1e6 ? `${(tokens / 1e6).toFixed(1)}M` : tokens >= 1e3 ? `${Math.round(tokens / 1e3)}K` : String(tokens);

interface LogEntry {
	at: number;
	key: string | null;
	tokens: number;
}
const logCache = new Map<string, { mtimeMs: number; entries: LogEntry[] }>();

/** Claude Code: the plan's limits if the status line hook reports them, else token counts from the session logs. */
export async function claude(now: number): Promise<UsageProvider> {
	const base: UsageProvider = { id: "claude", name: "Claude", plan: null, meters: [], note: null };
	const limits = await claudeLimits(now);
	if (limits) return { ...base, meters: limits };
	const files = await recentFiles(join(CLAUDE_HOME, "projects"), now - 7 * DAY, (name) => name.endsWith(".jsonl"));
	if (files.length === 0) return { ...base, note: "直近7日の記録がありません" };
	const seen = new Set<string>();
	let fiveHours = 0;
	let week = 0;
	const live = new Set(files.map((file) => file.path));
	for (const path of logCache.keys()) if (!live.has(path)) logCache.delete(path);
	for (const file of files) {
		// Logs can be large and this runs every minute: a file is parsed again only after it changed.
		let known = logCache.get(file.path);
		if (!known || known.mtimeMs !== file.mtimeMs) {
			const entries: LogEntry[] = [];
			await eachJsonLine(file.path, '"usage"', (entry) => {
				const message = entry.message as { id?: string; usage?: Record<string, number> } | undefined;
				const at = Date.parse(String(entry.timestamp ?? ""));
				if (!message?.usage || !Number.isFinite(at)) return;
				const { input_tokens = 0, output_tokens = 0, cache_creation_input_tokens = 0 } = message.usage;
				entries.push({ at, key: message.id ? `${message.id}:${entry.requestId}` : null, tokens: input_tokens + output_tokens + cache_creation_input_tokens });
			}).catch(() => {});
			known = { mtimeMs: file.mtimeMs, entries };
			logCache.set(file.path, known);
		}
		for (const { at, key, tokens } of known.entries) {
			if (at < now - 7 * DAY) continue;
			// A resumed session repeats earlier messages in a new file.
			if (key !== null) {
				if (seen.has(key)) continue;
				seen.add(key);
			}
			week += tokens;
			if (at >= now - 5 * HOUR) fiveHours += tokens;
		}
	}
	return {
		...base,
		meters: [
			{ label: "5時間", usedPercent: null, detail: `${compact(fiveHours)} トークン`, resetsAt: null },
			{ label: "7日", usedPercent: null, detail: `${compact(week)} トークン`, resetsAt: null },
		],
		note: "この PC での使用量です。上限に対する割合は、Claude Code のステータスラインに登録すると出ます",
		canEnableLimits: process.platform !== "win32" && !(await claudeHookRegistered()),
	};
}
