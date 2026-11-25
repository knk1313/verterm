// GitHub Copilot: `gh api /copilot_internal/user` (the gh CLI's own login).
// The only network call in the usage report; an undocumented endpoint.

import type { UsageMeter, UsageProvider } from "../../shared/config";

interface CopilotQuota {
	unlimited?: boolean;
	has_quota?: boolean;
	percent_remaining?: number;
	remaining?: number;
	entitlement?: number;
}

export async function copilot(): Promise<UsageProvider> {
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
