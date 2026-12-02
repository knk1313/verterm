// OpenAI Codex: the rate limits Codex records in its session logs
// ($CODEX_HOME/sessions, ~/.codex by default), whichever Codex wrote them: the
// CLI, the desktop app, the editor extension. Local files only. The meters are
// the last record's, so the note says when and where it was made: a session in
// the desktop app shows here without Codex ever running in verTerm.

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

interface Recorded {
	limits: CodexLimits;
	/** When the record was made (ms), null if the line had no time. */
	at: number | null;
	/** Which Codex wrote the log (session_meta's originator), null if unknown. */
	originator: string | null;
}

// This runs every minute and the logs can be large: a file is read again only after it changed.
const limitsCache = new Map<string, { mtimeMs: number; recorded: Recorded | null }>();
// Which Codex wrote a log never changes (its first line): read once per file, not at every change.
const originatorCache = new Map<string, string | null>();

async function originatorOf(path: string): Promise<string | null> {
	if (originatorCache.has(path)) return originatorCache.get(path) ?? null;
	let originator: string | null = null;
	try {
		await eachJsonLine(path, '"session_meta"', (entry) => {
			const found = (entry.payload as { originator?: unknown } | undefined)?.originator;
			if (typeof found === "string" && !originator) originator = found;
		});
	} catch {
		// Not readable now: tried again at the next update, not remembered as unknown.
		return null;
	}
	originatorCache.set(path, originator);
	return originator;
}

async function latestLimits(file: { path: string; mtimeMs: number }): Promise<Recorded | null> {
	const known = limitsCache.get(file.path);
	if (known && known.mtimeMs === file.mtimeMs) return known.recorded;
	let recorded: Recorded | null = null;
	await eachJsonLine(file.path, '"rate_limits"', (entry) => {
		const limits = (entry.payload as { rate_limits?: CodexLimits } | undefined)?.rate_limits;
		if (!limits?.primary && !limits?.secondary) return;
		const at = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
		recorded = { limits, at: Number.isNaN(at) ? null : at, originator: null };
	}).catch(() => {});
	if (recorded) (recorded as Recorded).originator = await originatorOf(file.path);
	limitsCache.set(file.path, { mtimeMs: file.mtimeMs, recorded });
	return recorded;
}

/** Which Codex wrote a log, in words; the raw name for one not known here. */
export function codexSource(originator: string | null): string {
	if (!originator) return "Codex";
	if (originator.includes("desktop")) return "Codex アプリ";
	if (originator.includes("vscode")) return "エディターの Codex";
	if (originator.includes("cli") || originator.includes("exec")) return "Codex CLI";
	return originator;
}

/** "Codex アプリの 11/30 14:50 の記録": where the meters come from (the plan is shown by the name already). */
export function codexNote(recorded: { at: number | null; originator: string | null }): string {
	const when = recorded.at === null ? "" : (() => {
		const date = new Date(recorded.at);
		return ` ${date.getMonth() + 1}/${date.getDate()} ${date.getHours()}:${String(date.getMinutes()).padStart(2, "0")}`;
	})();
	return `${codexSource(recorded.originator)}の${when} の記録`.replace("の の", "の");
}

export async function codex(now: number): Promise<UsageProvider> {
	const base: UsageProvider = { id: "openai", name: "OpenAI Codex", plan: null, meters: [], note: null };
	// $CODEX_HOME when the user moved Codex's folder (as the hook registration does).
	const files = await recentFiles(join(await codexHome(), "sessions"), now - 30 * DAY, (name) => name.startsWith("rollout-") && name.endsWith(".jsonl"));
	const recent = files.slice(0, 8);
	const live = new Set(recent.map((file) => file.path));
	for (const path of limitsCache.keys()) if (!live.has(path)) limitsCache.delete(path);
	for (const path of originatorCache.keys()) if (!live.has(path)) originatorCache.delete(path);
	// The newest session that recorded limits holds the latest known state.
	for (const file of recent) {
		const recorded = await latestLimits(file);
		if (!recorded) continue;
		const { limits } = recorded;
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
		const plan = limits.plan_type ?? null;
		return { ...base, plan, meters: [...meter(limits.primary), ...meter(limits.secondary)], note: null, source: codexNote(recorded) };
	}
	return { ...base, note: files.length > 0 ? "制限の記録がありません" : "Codex の記録がありません" };
}
