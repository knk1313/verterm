// OpenAI Codex: the rate limits the Codex CLI records in its session logs
// ($CODEX_HOME/sessions, ~/.codex by default). Local files only.

import { join } from "node:path";
import type { UsageMeter, UsageProvider } from "../../shared/config";
import { DAY, eachJsonLine, recentFiles } from "./logs";
import { codexHome } from "../codex-config";

interface CodexWindow {
	used_percent?: number;
	window_minutes?: number;
	resets_at?: number;
}

interface CodexLimits {
	primary?: CodexWindow;
	secondary?: CodexWindow;
	plan_type?: string;
}

// This runs every minute and the logs can be large: a file is read again only after it changed.
const limitsCache = new Map<string, { mtimeMs: number; limits: CodexLimits | null }>();

async function latestLimits(file: { path: string; mtimeMs: number }): Promise<CodexLimits | null> {
	const known = limitsCache.get(file.path);
	if (known && known.mtimeMs === file.mtimeMs) return known.limits;
	let latest: CodexLimits | null = null;
	await eachJsonLine(file.path, '"rate_limits"', (entry) => {
		const limits = (entry.payload as { rate_limits?: CodexLimits } | undefined)?.rate_limits;
		if (limits?.primary || limits?.secondary) latest = limits;
	}).catch(() => {});
	limitsCache.set(file.path, { mtimeMs: file.mtimeMs, limits: latest });
	return latest;
}

export async function codex(now: number): Promise<UsageProvider> {
	const base: UsageProvider = { id: "openai", name: "OpenAI Codex", plan: null, meters: [], note: null };
	// $CODEX_HOME when the user moved Codex's folder (as the hook registration does).
	const files = await recentFiles(join(await codexHome(), "sessions"), now - 30 * DAY, (name) => name.startsWith("rollout-") && name.endsWith(".jsonl"));
	const recent = files.slice(0, 8);
	const live = new Set(recent.map((file) => file.path));
	for (const path of limitsCache.keys()) if (!live.has(path)) limitsCache.delete(path);
	// The newest session that recorded limits holds the latest known state.
	for (const file of recent) {
		const limits = await latestLimits(file);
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
