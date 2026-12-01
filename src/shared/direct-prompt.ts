// A prompt typed straight into Claude Code (Issue #43): whether verTerm lets
// it through or stops it to switch the model first. Claude Code's
// UserPromptSubmit hook (agent-hook.sh) hands each prompt to verTerm and
// waits for the answer (src/bun/direct-prompt.ts). Shared so the in-app
// smoke test can check the rules without a model or a Claude Code.

import type { TaskModel } from "./config";

export const MODEL_NAMES: Record<TaskModel, string> = { sonnet: "Sonnet", opus: "Opus", fable: "Fable" };

/** Does Claude Code's model id ("claude-sonnet-5-5") or name ("Sonnet 5.5") say it is `model`? */
export const isModel = (report: { id: string | null; displayName: string | null }, model: TaskModel) =>
	[report.id, report.displayName].some((name) => name?.toLowerCase().includes(model));

/**
 * Why a prompt goes through without being judged, or null when it is judged:
 * a slash command or a shell escape (not a task), a short reply ("はい",
 * "続けて"), or the prompt verTerm itself just sent again after switching.
 */
export function skipJudging(prompt: string, minChars: number, resent: string | null): string | null {
	const text = prompt.trim();
	// Compared loosely: Claude Code may hand the text back with other line endings or spaces at the ends.
	if (resent !== null && sameText(prompt, resent)) return "verTerm が送り直した本文";
	if (text.startsWith("/")) return "コマンド";
	if (text.startsWith("!")) return "シェルの実行";
	if ([...text].length < minChars) return "短い入力";
	return null;
}

const normalised = (text: string) => text.replace(/\r\n?/g, "\n").trim();
/** The same prompt, give or take line endings and spaces at either end. */
export const sameText = (a: string, b: string) => normalised(a) === normalised(b);

/**
 * After judging: switch (to the chosen model) only when Claude Code's status
 * line says the session is on another one. Without a report there is no way
 * to confirm a /model, so the prompt goes through as it is.
 */
export function switchTo(chosen: TaskModel, current: { id: string | null; displayName: string | null } | null): TaskModel | null {
	if (!current?.id) return null;
	return isModel(current, chosen) ? null : chosen;
}
