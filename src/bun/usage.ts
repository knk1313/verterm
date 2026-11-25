// How much of each AI coding plan is used, for the sidebar.
//
//   Claude Code    : the rate limits it passes to its status line command, once the
//                    user registers Green's script for that (installClaudeHook);
//                    until then, token counts from its session logs, no percentage.
//   OpenAI Codex   : the rate limits the Codex CLI records in its session logs
//                    (~/.codex/sessions). Local files only.
//   GitHub Copilot : `gh api /copilot_internal/user` (the gh CLI's own login).
//                    The only network call here; an undocumented endpoint.
//
// Nothing is read from a keychain and no token is handled by Green itself.

import { createReadStream } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { UsageMeter, UsageProvider, UsageReport } from "../shared/config";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Files under `dir` (recursively) modified after `since`, newest first. */
async function recentFiles(dir: string, since: number, matches: (name: string) => boolean, depth = 5): Promise<{ path: string; mtimeMs: number }[]> {
	const found: { path: string; mtimeMs: number }[] = [];
	const walk = async (current: string, left: number) => {
		const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
		await Promise.all(
			entries.map(async (entry) => {
				const path = join(current, entry.name);
				if (entry.isDirectory()) {
					if (left > 0) await walk(path, left - 1);
				} else if (matches(entry.name)) {
					const info = await stat(path).catch(() => null);
					if (info && info.mtimeMs >= since) found.push({ path, mtimeMs: info.mtimeMs });
				}
			}),
		);
	};
	await walk(dir, depth);
	return found.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

async function eachJsonLine(path: string, needle: string, visit: (value: Record<string, unknown>) => void) {
	const lines = createInterface({ input: createReadStream(path, "utf8"), crlfDelay: Number.POSITIVE_INFINITY });
	for await (const line of lines) {
		if (!line.includes(needle)) continue; // skip the parse for the bulk of the log
		try {
			visit(JSON.parse(line) as Record<string, unknown>);
		} catch {
			// a line still being written
		}
	}
}

const compact = (tokens: number) =>
	tokens >= 1e9 ? `${(tokens / 1e9).toFixed(1)}B` : tokens >= 1e6 ? `${(tokens / 1e6).toFixed(1)}M` : tokens >= 1e3 ? `${Math.round(tokens / 1e3)}K` : String(tokens);

/** Where the status line hook (see installClaudeHook) leaves what Claude Code told it. */
const CLAUDE_STATUS = join(homedir(), ".green", "claude-status.json");
const CLAUDE_HOOK = join(homedir(), ".green", "claude-statusline.sh");

// Claude Code hands its status line command a JSON document that includes the
// plan's rate limits (documented). This script keeps the latest copy for Green
// and prints a short line; no login data is involved. POSIX shells only.
const HOOK_SCRIPT = `#!/bin/sh
# Written by Green. Register it in ~/.claude/settings.json:
#   "statusLine": { "type": "command", "command": "~/.green/claude-statusline.sh" }
# To keep an existing status line, pass its command as arguments:
#   "command": "~/.green/claude-statusline.sh ~/.claude/statusline.sh"
input=$(cat)
dir="$HOME/.green"
mkdir -p "$dir"
printf '%s' "$input" > "$dir/claude-status.json.tmp" && mv "$dir/claude-status.json.tmp" "$dir/claude-status.json"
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

/** Put the status line script in ~/.green (it does nothing until the user registers it). */
export async function installClaudeHook() {
	if (process.platform === "win32") return;
	try {
		await mkdir(join(homedir(), ".green"), { recursive: true });
		if ((await readFile(CLAUDE_HOOK, "utf8").catch(() => "")) !== HOOK_SCRIPT) await writeFile(CLAUDE_HOOK, HOOK_SCRIPT, { mode: 0o755 });
	} catch (error) {
		console.error("[green] could not write the Claude status line script:", error);
	}
}

const CLAUDE_SETTINGS = join(homedir(), ".claude", "settings.json");
const HOOK_COMMAND = "~/.green/claude-statusline.sh";

async function readClaudeSettings(): Promise<Record<string, unknown> | null> {
	const text = await readFile(CLAUDE_SETTINGS, "utf8").catch(() => "{}");
	try {
		const parsed = JSON.parse(text) as unknown;
		return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
	} catch {
		return null; // not plain JSON: leave it to the user
	}
}

async function claudeHookRegistered(): Promise<boolean> {
	const command = ((await readClaudeSettings())?.statusLine as { command?: unknown } | undefined)?.command;
	return typeof command === "string" && command.includes("claude-statusline.sh");
}

/**
 * Register the status line script in Claude Code's own settings, on the
 * user's request (a button in the usage panel). An existing status line
 * command is kept: the script runs it and shows its output unchanged.
 * Throws an Error with a user-facing message.
 */
export async function enableClaudeLimits(): Promise<void> {
	if (process.platform === "win32") throw new Error("Windows では未対応です");
	await installClaudeHook();
	const settings = await readClaudeSettings();
	if (!settings) throw new Error("~/.claude/settings.json を読み取れません。手で登録してください");
	const existing = settings.statusLine as { type?: unknown; command?: unknown } | undefined;
	if (typeof existing?.command === "string" && existing.command.includes("claude-statusline.sh")) return;
	if (existing !== undefined && (existing.type !== "command" || typeof existing.command !== "string")) {
		throw new Error("ステータスラインに別の種類の設定があります。手で登録してください");
	}
	settings.statusLine = { ...existing, type: "command", command: existing ? `${HOOK_COMMAND} ${existing.command}` : HOOK_COMMAND };
	await mkdir(join(homedir(), ".claude"), { recursive: true });
	await writeFile(CLAUDE_SETTINGS, `${JSON.stringify(settings, null, 2)}\n`);
	cached = null;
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

interface LogEntry {
	at: number;
	key: string | null;
	tokens: number;
}
const logCache = new Map<string, { mtimeMs: number; entries: LogEntry[] }>();

async function claude(now: number): Promise<UsageProvider> {
	const base: UsageProvider = { id: "claude", name: "Claude", plan: null, meters: [], note: null };
	const limits = await claudeLimits(now);
	if (limits) return { ...base, meters: limits };
	const files = await recentFiles(join(homedir(), ".claude", "projects"), now - 7 * DAY, (name) => name.endsWith(".jsonl"));
	if (files.length === 0) return { ...base, note: "直近7日の記録がありません" };
	const seen = new Set<string>();
	let fiveHours = 0;
	let week = 0;
	for (const path of logCache.keys()) if (!files.some((file) => file.path === path)) logCache.delete(path);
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

interface CodexWindow {
	used_percent?: number;
	window_minutes?: number;
	resets_at?: number;
}

async function codex(now: number): Promise<UsageProvider> {
	const base: UsageProvider = { id: "openai", name: "OpenAI Codex", plan: null, meters: [], note: null };
	const files = await recentFiles(join(homedir(), ".codex", "sessions"), now - 30 * DAY, (name) => name.startsWith("rollout-") && name.endsWith(".jsonl"));
	// The newest session that recorded limits holds the latest known state.
	for (const file of files.slice(0, 8)) {
		let latest: { primary?: CodexWindow; secondary?: CodexWindow; plan_type?: string } | null = null;
		await eachJsonLine(file.path, '"rate_limits"', (entry) => {
			const limits = (entry.payload as { rate_limits?: typeof latest } | undefined)?.rate_limits;
			if (limits?.primary || limits?.secondary) latest = limits;
		}).catch(() => {});
		const limits = latest as { primary?: CodexWindow; secondary?: CodexWindow; plan_type?: string } | null;
		if (!limits) continue;
		const meter = (window: CodexWindow | undefined): UsageMeter[] => {
			if (!window || typeof window.used_percent !== "number") return [];
			const minutes = window.window_minutes ?? 0;
			const resetsAt = window.resets_at ? window.resets_at * 1000 : null;
			// Past its reset time the window has started over.
			const used = resetsAt !== null && resetsAt <= now ? 0 : window.used_percent;
			return [
				{
					label: minutes >= 1440 ? `${Math.round(minutes / 1440)}日` : `${Math.round(minutes / 60)}時間`,
					usedPercent: used,
					detail: `${Math.round(used)}%`,
					resetsAt: resetsAt !== null && resetsAt > now ? resetsAt : null,
				},
			];
		};
		return { ...base, plan: limits.plan_type ?? null, meters: [...meter(limits.primary), ...meter(limits.secondary)], note: null };
	}
	return { ...base, note: files.length > 0 ? "制限の記録がありません" : "Codex CLI の記録がありません" };
}

interface CopilotQuota {
	unlimited?: boolean;
	has_quota?: boolean;
	percent_remaining?: number;
	remaining?: number;
	entitlement?: number;
}

async function copilot(): Promise<UsageProvider> {
	const base: UsageProvider = { id: "copilot", name: "GitHub Copilot", plan: null, meters: [], note: null };
	let text = "";
	try {
		const proc = Bun.spawn(["gh", "api", "/copilot_internal/user"], {
			stdout: "pipe",
			stderr: "ignore",
			stdin: "ignore",
			env: { ...process.env, GH_PROMPT_DISABLED: "1" },
		});
		const timer = setTimeout(() => proc.kill(), 10_000);
		text = await new Response(proc.stdout).text();
		clearTimeout(timer);
		if ((await proc.exited) !== 0) return { ...base, note: "取得できません（gh のログインか Copilot の契約を確認）" };
	} catch {
		return { ...base, note: "gh コマンドがありません" };
	}
	try {
		const user = JSON.parse(text) as { copilot_plan?: string; quota_reset_date?: string; quota_snapshots?: Record<string, CopilotQuota> };
		const reset = user.quota_reset_date ? Date.parse(user.quota_reset_date) : Number.NaN;
		const names: [string, string][] = [
			["premium_interactions", "プレミアム"],
			["chat", "チャット"],
			["completions", "補完"],
		];
		const meters = names.flatMap(([key, label]): UsageMeter[] => {
			const quota = user.quota_snapshots?.[key];
			if (!quota || quota.unlimited || quota.has_quota === false || typeof quota.percent_remaining !== "number") return [];
			const used = Math.min(100, Math.max(0, 100 - quota.percent_remaining));
			const counts = typeof quota.entitlement === "number" && typeof quota.remaining === "number" ? `${quota.entitlement - quota.remaining} / ${quota.entitlement}` : `${Math.round(used)}%`;
			return [{ label, usedPercent: used, detail: counts, resetsAt: Number.isFinite(reset) ? reset : null }];
		});
		return { ...base, plan: user.copilot_plan ?? null, meters, note: meters.length === 0 ? "上限のない契約です" : null };
	} catch {
		return { ...base, note: "応答を読み取れません" };
	}
}

/** Fixed numbers for smoke runs and screenshots: no user files, no network. */
function demo(now: number): UsageReport {
	return {
		fetchedAt: now,
		providers: [
			{ id: "claude", name: "Claude", plan: null, note: null, meters: [
				{ label: "5時間", usedPercent: 46, detail: "46%", resetsAt: now + 1.6 * HOUR },
				{ label: "7日", usedPercent: 18, detail: "18%", resetsAt: now + 3.1 * DAY },
			] },
			{ id: "openai", name: "OpenAI Codex", plan: "plus", note: null, meters: [
				{ label: "5時間", usedPercent: 34, detail: "34%", resetsAt: now + 2.4 * HOUR },
				{ label: "7日", usedPercent: 12, detail: "12%", resetsAt: now + 4.2 * DAY },
			] },
			{ id: "copilot", name: "GitHub Copilot", plan: "individual", note: null, meters: [
				{ label: "プレミアム", usedPercent: 21, detail: "63 / 300", resetsAt: now + 6 * DAY },
			] },
		],
	};
}

let cached: UsageReport | null = null;
let pending: Promise<UsageReport> | null = null;

/** The current usage, re-read at most once a minute (Copilot: the same cadence, one request). */
export function usageReport(isDemo: boolean, force = false): Promise<UsageReport> {
	const now = Date.now();
	if (isDemo) return Promise.resolve(demo(now));
	if (!force && cached && now - cached.fetchedAt < 60_000) return Promise.resolve(cached);
	pending ??= Promise.all([claude(now), codex(now), copilot()])
		.then((providers) => (cached = { fetchedAt: Date.now(), providers }))
		.finally(() => {
			pending = null;
		});
	return pending;
}
