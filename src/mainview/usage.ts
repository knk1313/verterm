// The usage panel at the bottom of the sidebar: how much of each AI coding
// plan is used, and when its window starts over. Data: src/bun/usage/.

import type { UsageCompactStyle, UsageMeter, UsageProvider, UsageReport, VertermConfig } from "../shared/config";
import { api } from "./api";
import { h, iconButton, textButton } from "./dom";
import { icons } from "./icons";
import { toast } from "./overlay";

const REFRESH_MS = 60_000;

/** Where each service shows its own usage. */
const PAGES: Record<UsageProvider["id"], string> = {
	claude: "https://claude.ai/settings/usage",
	openai: "https://chatgpt.com/codex/settings/usage",
	copilot: "https://github.com/settings/copilot/features",
	antigravity: "https://antigravity.google",
};

/** "あと 2時間" / "あと 4日" until `at`. */
function remaining(at: number, now: number): string {
	const minutes = Math.max(1, Math.round((at - now) / 60_000));
	if (minutes < 60) return `あと ${minutes}分`;
	if (minutes < 48 * 60) return `あと ${Math.round(minutes / 60)}時間`;
	return `あと ${Math.round(minutes / 1440)}日`;
}

/** ".full" from 90%, ".high" from 70%: the same colours open and folded. */
const levelOf = (percent: number | null) => (percent === null ? "" : percent >= 90 ? ".full" : percent >= 70 ? ".high" : "");

const resetTitle = (meter: UsageMeter, now: number) =>
	meter.resetsAt ? `${meter.label}: ${new Date(meter.resetsAt).toLocaleString()} にリセット（${remaining(meter.resetsAt, now)}）` : meter.label;

const clampPercent = (percent: number) => Math.min(100, Math.max(0, percent));

function meterRow(meter: UsageMeter, now: number): HTMLElement {
	const percent = meter.usedPercent;
	const level = levelOf(percent);
	return h(
		`div.usage-meter${level}`,
		{ title: meter.resetsAt ? `${new Date(meter.resetsAt).toLocaleString()} にリセット` : undefined },
		h("span.usage-label", null, meter.label),
		percent === null ? h("span.usage-track.none") : h("span.usage-track", null, h("span.usage-fill", { style: `width: ${clampPercent(percent)}%` })),
		h("span.usage-detail", null, meter.detail),
		h("span.usage-reset", null, meter.resetsAt ? remaining(meter.resetsAt, now) : ""),
	);
}

const providerLink = (provider: UsageProvider, label = provider.name) =>
	h("button.usage-link", { title: `${provider.name} の使用量のページを開く`, onClick: () => void window.open(PAGES[provider.id]) }, label);

/** The short name for the pie layout, where services share the sidebar's width. */
const SHORT_NAMES: Record<UsageProvider["id"], string> = { claude: "Claude", openai: "Codex", copilot: "Copilot", antigravity: "AGY" };

/**
 * What a folded meter says: the percentage, or the count when there is no
 * percentage to give. A percentage keeps the room of "100%" (see the CSS), so
 * a bar does not move when its number gains or loses a digit.
 */
const amount = (meter: UsageMeter) =>
	meter.usedPercent === null ? meter.detail : h("span.usage-percent", null, h("span", null, `${Math.round(meter.usedPercent)}%`));

/**
 * Folded, "bar": one line per meter, so a service with two windows takes two
 * lines. Every line shares one grid (name, window, bar, amount), so the bars
 * start and end at the same x whatever the names and amounts are.
 */
function compactBarGroup(provider: UsageProvider, now: number): HTMLElement {
	const lines = Math.max(1, provider.meters.length);
	return h(
		"div.usage-compact-row",
		{ "data-provider": provider.id, title: provider.note ?? provider.source ?? undefined },
		h("span.usage-compact-name", { style: `grid-row: span ${lines}` }, providerLink(provider, SHORT_NAMES[provider.id])),
		...(provider.meters.length > 0
			? provider.meters.map((meter) =>
					h(
						`span.usage-compact-meter${levelOf(meter.usedPercent)}`,
						{ title: resetTitle(meter, now) },
						h("span.usage-compact-label", null, meter.label),
						meter.usedPercent === null
							? null
							: h("span.usage-track.mini", null, h("span.usage-fill", { style: `width: ${clampPercent(meter.usedPercent)}%` })),
						// No percentage: the count takes the bar's place as well.
						h(`span.usage-compact-amount${meter.usedPercent === null ? ".wide" : ""}`, null, amount(meter)),
					),
				)
			: [h("span.usage-compact-meter", null, h("span.usage-compact-amount.wide", null, "—"))]),
	);
}

/** A pie (SVG, so its shape does not depend on the font) filled to `percent`. */
function pie(percent: number | null): SVGSVGElement {
	const ns = "http://www.w3.org/2000/svg";
	const svg = document.createElementNS(ns, "svg");
	svg.setAttribute("viewBox", "0 0 20 20");
	svg.setAttribute("class", "usage-pie");
	svg.setAttribute("aria-hidden", "true");
	const ring = document.createElementNS(ns, "circle");
	ring.setAttribute("cx", "10");
	ring.setAttribute("cy", "10");
	ring.setAttribute("r", "8");
	ring.setAttribute("class", "usage-pie-track");
	svg.append(ring);
	if (percent !== null && percent > 0) {
		// A stroke as wide as the radius, dashed to the share: a filled wedge from 12 o'clock.
		const wedge = document.createElementNS(ns, "circle");
		const length = 2 * Math.PI * 4;
		wedge.setAttribute("cx", "10");
		wedge.setAttribute("cy", "10");
		wedge.setAttribute("r", "4");
		wedge.setAttribute("class", "usage-pie-fill");
		wedge.setAttribute("stroke-dasharray", `${(Math.min(100, percent) / 100) * length} ${length}`);
		wedge.setAttribute("transform", "rotate(-90 10 10)");
		svg.append(wedge);
	}
	return svg;
}

/** Holds a pie's room where there is no meter, so the "—" lines up with the other services' amounts. */
function emptyPie(): SVGSVGElement {
	const svg = pie(null);
	svg.classList.add("placeholder");
	return svg;
}

/**
 * Folded, "pie": one cell per meter, all cells the same width, each service's
 * name centred over its own cells. Two windows give two cells, and "0%" takes
 * as much room as "100%".
 */
function compactPieGroup(provider: UsageProvider, now: number): HTMLElement {
	const cells = Math.max(1, provider.meters.length);
	return h(
		"div.usage-compact-column",
		{ "data-provider": provider.id, title: provider.note ?? provider.source ?? undefined, style: `grid-column: span ${cells}` },
		providerLink(provider, SHORT_NAMES[provider.id]),
		...(provider.meters.length > 0
			? provider.meters.map((meter) =>
					h(
						`span.usage-compact-meter${levelOf(meter.usedPercent)}`,
						{ title: resetTitle(meter, now) },
						pie(meter.usedPercent),
						h("span.usage-compact-amount", null, amount(meter)),
						h("span.usage-compact-label", null, meter.label),
					),
				)
			: [h("span.usage-compact-meter", null, emptyPie(), h("span.usage-compact-amount", null, "—"))]),
	);
}

function providerBlock(provider: UsageProvider, now: number, enableLimits: () => void): HTMLElement {
	return h(
		"div.usage-provider",
		{ "data-provider": provider.id, title: provider.note ?? provider.source ?? undefined },
		h(
			"div.usage-name",
			null,
			providerLink(provider),
			provider.plan ? h("span.usage-plan", null, provider.plan) : null,
		),
		...(provider.meters.length > 0 ? provider.meters.map((meter) => meterRow(meter, now)) : [h("div.usage-note", null, provider.note ?? "情報がありません")]),
		provider.canEnableLimits
			? textButton("使用率を表示する", enableLimits, {
					className: "usage-enable",
					attrs: { title: "Claude Code のステータスライン（~/.claude/settings.json）に verTerm のスクリプトを登録します。今のステータスラインの表示は残ります" },
				})
			: null,
	);
}

export interface UsagePanel {
	/** Re-read now (after the setting changed, or on demand). */
	refresh(force?: boolean): Promise<void>;
	/** Draw again from the last numbers (after a setting that changes the layout). */
	redraw(): void;
}

/**
 * The panel at the bottom of the sidebar. `settings` is the live usage section
 * of the configuration; `save` writes it after the heading folds or opens the
 * panel (the folded state is kept between launches).
 */
export function setupUsage(el: HTMLElement, settings: () => VertermConfig["usage"], save: () => void): UsagePanel {
	let report: UsageReport | null = null;
	/** A window too short for the open panel and the group list above it. */
	const short = matchMedia("(max-height: 700px)");
	let openedShort = false;
	const reload = iconButton(icons.refresh, "使用量を更新", () => void refresh(true));
	const chevron = h("span.usage-chevron", { html: icons.chevron, "aria-hidden": "true" });
	const toggle = h("button.usage-toggle", { "aria-controls": "usage", onClick: () => {
		if (short.matches) {
			// Folded for want of room, not by choice: opened (or folded again) for now, and not remembered.
			openedShort = !openedShort;
			draw();
			return;
		}
		settings().collapsed = !settings().collapsed;
		draw();
		save();
	} }, chevron, h("span.usage-title", null, "使用量"));
	const head = h("div.usage-head", null, toggle, reload);
	const draw = () => {
		const { show } = settings();
		const collapsed = short.matches ? !openedShort : settings().collapsed;
		el.hidden = !show || !report || report.providers.length === 0;
		if (el.hidden || !report) return;
		const now = Date.now();
		const style: UsageCompactStyle = settings().compact === "pie" ? "pie" : "bar";
		el.classList.toggle("collapsed", collapsed);
		el.dataset.compact = collapsed ? style : "";
		toggle.setAttribute("aria-expanded", String(!collapsed));
		toggle.title = collapsed ? "使用量を開く" : "使用量を畳む";
		const providers = report.providers;
		// Each layout is one grid over all the services, so the columns line up across them.
		const cells = providers.reduce((sum, provider) => sum + Math.max(1, provider.meters.length), 0);
		const body = !collapsed
			? [h("div.usage-list", null, ...providers.map((provider) => providerBlock(provider, now, enableLimits)))]
			: style === "pie"
				? [h("div.usage-compact-pies-row", { style: `grid-template-columns: repeat(${cells}, minmax(max-content, 1fr))` }, ...providers.map((provider) => compactPieGroup(provider, now)))]
				: [h("div.usage-compact-bars", null, ...providers.map((provider) => compactBarGroup(provider, now)))];
		// The heading stays in place: taking it out and back would drop the keyboard focus on its toggle.
		if (head.parentElement !== el) el.prepend(head);
		while (head.nextSibling) head.nextSibling.remove();
		el.append(...body);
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
		if (!settings().show) {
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
	short.addEventListener("change", () => {
		openedShort = false;
		draw();
	});
	setInterval(() => {
		if (!document.hidden) void refresh();
	}, REFRESH_MS);
	void refresh();
	return { refresh, redraw: draw };
}
