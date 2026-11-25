// How much of each AI coding plan is used, for the sidebar.
//
//   Claude Code    : token counts from its local session logs (~/.claude/projects).
//                    The plan limits are not stored locally, so no percentage.
//   OpenAI Codex   : the rate limits the Codex CLI records in its session logs
//                    (~/.codex/sessions). Local files only.
//   GitHub Copilot : `gh api /copilot_internal/user` (the gh CLI's own login).
//                    The only network call here; an undocumented endpoint.
//
// Nothing is read from a keychain and no token is handled by Green itself.

import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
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

async function claude(now: number): Promise<UsageProvider> {
	const base: UsageProvider = { id: "claude", name: "Claude", plan: null, meters: [], note: null };
	const files = await recentFiles(join(homedir(), ".claude", "projects"), now - 7 * DAY, (name) => name.endsWith(".jsonl"));
	if (files.length === 0) return { ...base, note: "直近7日の記録がありません" };
	const seen = new Set<string>();
	let fiveHours = 0;
	let week = 0;
	for (const file of files) {
		await eachJsonLine(file.path, '"usage"', (entry) => {
			const message = entry.message as { id?: string; usage?: Record<string, number> } | undefined;
			const at = Date.parse(String(entry.timestamp ?? ""));
			if (!message?.usage || !Number.isFinite(at) || at < now - 7 * DAY) return;
			// A resumed session repeats earlier messages in a new file.
			const key = `${message.id}:${entry.requestId}`;
			if (message.id && seen.has(key)) return;
			seen.add(key);
			const { input_tokens = 0, output_tokens = 0, cache_creation_input_tokens = 0 } = message.usage;
			const tokens = input_tokens + output_tokens + cache_creation_input_tokens;
			week += tokens;
			if (at >= now - 5 * HOUR) fiveHours += tokens;
		}).catch(() => {});
	}
	return {
		...base,
		meters: [
			{ label: "5時間", usedPercent: null, detail: `${compact(fiveHours)} トークン`, resetsAt: null },
			{ label: "7日", usedPercent: null, detail: `${compact(week)} トークン`, resetsAt: null },
		],
		note: "この Mac での使用量です。プランの上限は取得していません",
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
				{ label: "5時間", usedPercent: null, detail: "412K トークン", resetsAt: null },
				{ label: "7日", usedPercent: null, detail: "8.6M トークン", resetsAt: null },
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
