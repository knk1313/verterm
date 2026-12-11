// Google Antigravity (`agy usage --json`): account quota usage from the agy CLI.
// Uses the CLI's own login; no credentials or tokens are handled by verTerm.

import type { UsageMeter, UsageProvider } from "../../shared/config";
import { NOT_FOUND, runCommand } from "../run";

interface AgyBucket {
	id?: string;
	name?: string;
	window?: string;
	remaining_fraction?: number;
	reset_time?: string;
}

interface AgyGroup {
	name?: string;
	buckets?: AgyBucket[];
}

interface AgyUsagePayload {
	status?: string;
	command?: {
		data?: {
			groups?: AgyGroup[];
		};
	};
}

const WINDOW_LABELS: Record<string, string> = {
	"5h": "5時間",
	weekly: "7日",
};

const WINDOW_ORDER: Record<string, number> = {
	"5h": 0,
	weekly: 1,
};

function labelFor(bucket: AgyBucket): string {
	const key = (bucket.window ?? "").toLowerCase();
	if (key in WINDOW_LABELS) return WINDOW_LABELS[key]!;
	if (/five hour|5h/i.test(bucket.name ?? "")) return "5時間";
	if (/weekly|7d/i.test(bucket.name ?? "")) return "7日";
	return bucket.window || bucket.name || "クォータ";
}

function orderFor(bucket: AgyBucket): number {
	const key = (bucket.window ?? "").toLowerCase();
	return key in WINDOW_ORDER ? WINDOW_ORDER[key]! : 99;
}

function toMeter(bucket: AgyBucket, now: number): UsageMeter | null {
	if (typeof bucket.remaining_fraction !== "number" || !Number.isFinite(bucket.remaining_fraction)) return null;
	const used = Math.min(100, Math.max(0, (1 - bucket.remaining_fraction) * 100));
	const parsedReset = bucket.reset_time ? Date.parse(bucket.reset_time) : Number.NaN;
	const resetsAt = Number.isFinite(parsedReset) && parsedReset > now ? parsedReset : null;
	return {
		label: labelFor(bucket),
		usedPercent: used,
		detail: `${Math.round(used)}%`,
		resetsAt,
	};
}

/** Parse the JSON output of `agy usage --json`. Exported for the smoke test. */
export function parseAntigravityUsage(text: string, now: number): UsageProvider {
	const base: UsageProvider = { id: "antigravity", name: "Antigravity", plan: null, meters: [], note: null };
	let payload: AgyUsagePayload;
	try {
		payload = JSON.parse(text) as AgyUsagePayload;
	} catch {
		return { ...base, note: "応答を読み取れません" };
	}
	const groups = payload.command?.data?.groups;
	if (!Array.isArray(groups) || groups.length === 0) {
		return { ...base, note: "使用量の情報がありません" };
	}
	// Primary meters: the Gemini models group (5h + 7d), falling back to the first group with buckets.
	const primary = groups.find((group) => /gemini/i.test(group.name ?? "") && (group.buckets?.length ?? 0) > 0) ?? groups.find((group) => (group.buckets?.length ?? 0) > 0);
	const sorted = [...(primary?.buckets ?? [])].sort((a, b) => orderFor(a) - orderFor(b));
	const meters = sorted.map((bucket) => toMeter(bucket, now)).filter((meter): meter is UsageMeter => meter !== null);
	if (meters.length === 0) return { ...base, note: "使用量の情報がありません" };

	// Mention secondary model groups (e.g. Claude / GPT via Antigravity) under the meters if any quota was used.
	const otherSummaries: string[] = [];
	for (const group of groups) {
		if (group === primary || !group.buckets?.length) continue;
		const usedBuckets = [...group.buckets]
			.sort((a, b) => orderFor(a) - orderFor(b))
			.map((bucket) => toMeter(bucket, now))
			.filter((meter): meter is UsageMeter => meter !== null && (meter.usedPercent ?? 0) > 0);
		if (usedBuckets.length === 0) continue;
		const shortGroup = /claude|gpt/i.test(group.name ?? "") ? "他モデル" : (group.name ?? "その他");
		otherSummaries.push(`${shortGroup}: ${usedBuckets.map((meter) => `${meter.label} ${meter.detail}`).join("・")}`);
	}

	return {
		...base,
		meters,
		...(otherSummaries.length > 0 ? { source: otherSummaries.join(" / ") } : {}),
	};
}

export async function antigravity(now: number): Promise<UsageProvider> {
	const base: UsageProvider = { id: "antigravity", name: "Antigravity", plan: null, meters: [], note: null };
	const result = await runCommand(["agy", "usage", "--json"], { timeoutMs: 10_000 });
	if (result.code === NOT_FOUND) return { ...base, note: "agy コマンドがありません" };
	if (!result.ok) return { ...base, note: "取得できません（agy のログインを確認）" };
	return parseAntigravityUsage(result.stdout, now);
}
