// The usage panel at the bottom of the sidebar: how much of each AI coding
// plan is used, and when its window starts over. Data: src/bun/usage.ts.

import type { UsageMeter, UsageProvider, UsageReport } from "../shared/config";
import { api } from "./api";
import { h, iconButton } from "./dom";
import { icons } from "./icons";
import { toast } from "./overlay";

const REFRESH_MS = 60_000;

/** Where each service shows its own usage. */
const PAGES: Record<UsageProvider["id"], string> = {
	claude: "https://claude.ai/settings/usage",
	openai: "https://chatgpt.com/codex/settings/usage",
	copilot: "https://github.com/settings/copilot/features",
};

/** "あと 2時間" / "あと 4日" until `at`. */
function remaining(at: number, now: number): string {
	const minutes = Math.max(1, Math.round((at - now) / 60_000));
	if (minutes < 60) return `あと ${minutes}分`;
	if (minutes < 48 * 60) return `あと ${Math.round(minutes / 60)}時間`;
	return `あと ${Math.round(minutes / 1440)}日`;
}

function meterRow(meter: UsageMeter, now: number): HTMLElement {
	const percent = meter.usedPercent;
	const level = percent === null ? "" : percent >= 90 ? ".full" : percent >= 70 ? ".high" : "";
	return h(
		`div.usage-meter${level}`,
		{ title: meter.resetsAt ? `${new Date(meter.resetsAt).toLocaleString()} にリセット` : undefined },
		h("span.usage-label", null, meter.label),
		percent === null ? h("span.usage-track.none") : h("span.usage-track", null, h("span.usage-fill", { style: `width: ${Math.min(100, Math.max(0, percent))}%` })),
		h("span.usage-detail", null, meter.detail),
		h("span.usage-reset", null, meter.resetsAt ? remaining(meter.resetsAt, now) : ""),
	);
}

function providerBlock(provider: UsageProvider, now: number, enableLimits: () => void): HTMLElement {
	return h(
		"div.usage-provider",
		{ "data-provider": provider.id, title: provider.note ?? undefined },
		h(
			"div.usage-name",
			null,
			h(
				"button.usage-link",
				{ title: `${provider.name} の使用量のページを開く`, onClick: () => void window.open(PAGES[provider.id]) },
				provider.name,
			),
			provider.plan ? h("span.usage-plan", null, provider.plan) : null,
		),
		...(provider.meters.length > 0 ? provider.meters.map((meter) => meterRow(meter, now)) : [h("div.usage-note", null, provider.note ?? "情報がありません")]),
		provider.canEnableLimits
			? h(
					"button.usage-enable",
					{ title: "Claude Code のステータスライン（~/.claude/settings.json）に Green のスクリプトを登録します。今のステータスラインの表示は残ります", onClick: enableLimits },
					"使用率を表示する",
				)
			: null,
	);
}

export interface UsagePanel {
	/** Re-read now (after the setting changed, or on demand). */
	refresh(force?: boolean): Promise<void>;
}

export function setupUsage(el: HTMLElement, enabled: () => boolean): UsagePanel {
	let report: UsageReport | null = null;
	const reload = iconButton(icons.refresh, "使用量を更新", () => void refresh(true));
	const head = h("div.usage-head", null, h("span", null, "使用量"), reload);
	const draw = () => {
		el.hidden = !enabled() || !report || report.providers.length === 0;
		if (el.hidden || !report) return;
		const now = Date.now();
		el.replaceChildren(head, ...report.providers.map((provider) => providerBlock(provider, now, enableLimits)));
	};
	const enableLimits = () => {
		api.enableClaudeLimits().then(
			() => {
				toast("登録しました。Claude Code で次に応答があると、使用率が出ます");
				void refresh(true);
			},
			(error) => toast(error instanceof Error ? error.message : String(error), "error"),
		);
	};
	const refresh = async (force = false) => {
		if (!enabled()) {
			draw();
			return;
		}
		reload.classList.add("busy");
		try {
			report = await api.usage(force);
		} catch {
			// keep showing the last known numbers
		}
		reload.classList.remove("busy");
		draw();
	};
	setInterval(() => {
		if (!document.hidden) void refresh();
	}, REFRESH_MS);
	void refresh();
	return { refresh };
}
