// How much of each AI coding plan is used, for the sidebar.
//
//   Claude Code    : the rate limits it passes to its status line command, once the
//                    user registers verTerm's script for that (installClaudeHook);
//                    until then, token counts from its session logs, no percentage.
//   OpenAI Codex   : the rate limits the Codex CLI records in its session logs
//                    ($CODEX_HOME/sessions). Local files only.
//   GitHub Copilot : `gh api /copilot_internal/user` (the gh CLI's own login).
//   Antigravity    : `agy usage --json` (the agy CLI's own login).
//
// Nothing is read from a keychain and no token is handled by verTerm itself.

import type { UsageReport } from "../../shared/config";
import { antigravity } from "./antigravity";
import { claude, registerClaudeStatusLine } from "./claude";
import { codex, codexNote } from "./codex";
import { copilot } from "./copilot";
import { DAY, HOUR } from "./logs";

export { installClaudeHook } from "./claude";

/** Fixed numbers for smoke runs and screenshots: no user files, no network. */
function demo(now: number): UsageReport {
	return {
		fetchedAt: now,
		providers: [
			{ id: "claude", name: "Claude", plan: null, note: null, meters: [
				{ label: "5時間", usedPercent: 46, detail: "46%", resetsAt: now + 1.6 * HOUR },
				{ label: "7日", usedPercent: 18, detail: "18%", resetsAt: now + 3.1 * DAY },
			] },
			// Recorded by another Codex (the desktop app), as on a machine where Codex never ran in verTerm.
			{ id: "openai", name: "OpenAI Codex", plan: "plus", note: null, source: codexNote({ at: now - 2 * HOUR, originator: "codex_work_desktop" }), meters: [
				{ label: "5時間", usedPercent: 34, detail: "34%", resetsAt: now + 2.4 * HOUR },
				{ label: "7日", usedPercent: 12, detail: "12%", resetsAt: now + 4.2 * DAY },
			] },
			{ id: "copilot", name: "GitHub Copilot", plan: "individual", note: null, meters: [
				{ label: "プレミアム", usedPercent: 21, detail: "63 / 300", resetsAt: now + 6 * DAY },
			] },
			{ id: "antigravity", name: "Antigravity", plan: null, note: null, meters: [
				{ label: "5時間", usedPercent: 14, detail: "14%", resetsAt: now + 4.4 * HOUR },
				{ label: "7日", usedPercent: 4, detail: "4%", resetsAt: now + 6.9 * DAY },
			] },
		],
	};
}

let cached: UsageReport | null = null;
let pending: Promise<UsageReport> | null = null;

/** The current usage, re-read at most once a minute (Copilot / Antigravity: the same cadence, one request). */
export function usageReport(isDemo: boolean, force = false): Promise<UsageReport> {
	const now = Date.now();
	if (isDemo) return Promise.resolve(demo(now));
	if (!force && cached && now - cached.fetchedAt < 60_000) return Promise.resolve(cached);
	pending ??= Promise.all([claude(now), codex(now), copilot(), antigravity(now)])
		.then((providers) => (cached = { fetchedAt: Date.now(), providers }))
		.finally(() => {
			pending = null;
		});
	return pending;
}

/** Register the status line script with Claude Code (see claude.ts); the next report reads the limits afresh. */
export async function enableClaudeLimits(): Promise<void> {
	if (await registerClaudeStatusLine()) cached = null;
}
