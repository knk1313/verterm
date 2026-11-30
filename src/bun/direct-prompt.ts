// Prompts typed straight into Claude Code (Issue #43). With the option on,
// verTerm's UserPromptSubmit hook (agent-hook.sh) leaves each prompt in
// PROMPT_JUDGE/<id>.req, tells the terminal (OSC 7777;verterm-prompt;<id>)
// and waits for <id>.res: empty to let the prompt through, or Claude Code's
// "block" JSON. A block stops the prompt (Claude Code puts it back in its
// input box and keeps it out of the conversation); the view then clears the
// box, switches with /model, and sends the same text again, which the next
// call recognises and lets through (src/mainview/task-queue.ts).
//
// Anything that goes wrong lets the prompt through as it is: the user's input
// is never lost. POSIX only, like the hooks (docs/platforms.md).

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ClaudeModelReport, TaskModel, TaskVerdict, VertermConfig } from "../shared/config";
import { sameText, skipJudging, switchTo } from "../shared/direct-prompt";
import { claudeModel, judgeTask } from "./task-judge";
import { VERTERM_HOME } from "./verterm-home";

/** Where the hook leaves prompts (the hook script names the same folder). */
export const PROMPT_JUDGE = join(VERTERM_HOME, "prompt-judge");

/** The hook waits 30 s; the judge gets less, so its answer still arrives. */
const JUDGE_TIMEOUT_MS = 20_000;
/** Past this (from the request), the hook may have given up and let the prompt through: answer nothing. */
const ANSWER_WITHIN_MS = 25_000;
/** How long a prompt verTerm is about to send again is recognised. */
const RESEND_MS = 60_000;
/** How long a prompt the task queue is about to type is recognised as already judged. */
export const JUDGED_MS = 60_000;
const REQUEST_ID = /^\d{1,10}-\d{1,12}$/;

/** Turn the hook's part on or off: it only asks while the flag file is there. */
/**
 * Requests and answers left over (a hook killed half-way, or a verTerm that
 * stopped): they hold prompts in full. Anything older than a minute goes;
 * a hook still waiting has at most 30 s. Returns the names removed.
 */
export function tidyPromptRequests(dir = PROMPT_JUDGE): string[] {
	const removed: string[] = [];
	try {
		for (const name of readdirSync(dir)) {
			if (/\.(req|res|tmp)$/.test(name) && Date.now() - statSync(join(dir, name)).mtimeMs > 60_000) {
				rmSync(join(dir, name), { force: true });
				removed.push(name);
			}
		}
	} catch {
		// No folder yet.
	}
	return removed;
}

/** At launch and when the setting changes: tidy up, and turn the hook's part on or off. */
export function syncPromptJudge(config: VertermConfig, dir = PROMPT_JUDGE) {
	if (process.platform === "win32") return;
	tidyPromptRequests(dir);
	try {
		if (config.queue.directJudge) {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			writeFileSync(join(dir, "on"), "");
		} else {
			rmSync(join(dir, "on"), { force: true });
		}
	} catch (error) {
		console.error("[verterm] could not switch prompt judging:", error);
	}
}

/** One terminal's memory of the prompt it is about to send again. */
export interface Resend {
	prompt: string;
	until: number;
}

export interface PromptAnswer {
	/** The text for <id>.res ("" lets the prompt through); null when too late to answer at all. */
	reply: string | null;
	/** Set when the view is to switch the model and send the prompt again. */
	resend: { prompt: string; model: TaskModel; reason: string } | null;
	/** Why it went through or was stopped (logged, and shown in smoke runs). */
	note: string;
}

const pass = (note: string): PromptAnswer => ({ reply: "", resend: null, note });

/** The judge and the session's model, replaceable in smoke runs (no model, no Claude Code there). */
export interface PromptJudging {
	judge(prompt: string, config: VertermConfig): Promise<TaskVerdict>;
	currentModel(cwd: string, session: string | null): Promise<ClaudeModelReport | null>;
}

const withTimeout = <T>(promise: Promise<T>, ms: number, fallback: T) =>
	Promise.race([promise, new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms))]);

export const realJudging: PromptJudging = {
	// Model only: a prompt typed by hand is not cleared, compacted or given a skill.
	judge: (prompt, config) => judgeTask({ task: prompt, previous: "", skills: [], model: config.queue.judgeModel }, config.queue.defaultModel, JUDGE_TIMEOUT_MS),
	currentModel: (cwd, session) => withTimeout(claudeModel(cwd, 0, session).catch(() => null), 2_000, null),
};

/**
 * Smoke runs: no model and no Claude Code. A prompt that says "SMOKE-SWITCH"
 * is judged Sonnet on a session reported to be on Opus, so the whole way
 * (stop, switch, send again) runs; anything else is judged Opus.
 */
export const SMOKE_JUDGING: PromptJudging = {
	judge: async (prompt) => ({ model: prompt.includes("SMOKE-SWITCH") ? "sonnet" : "opus", context: "continue", skill: null, reasons: { model: "スモークテスト", context: "", skill: "" } }),
	currentModel: async () => ({ id: "claude-opus-5-5", displayName: "Opus 5.5", sessionId: null, at: Date.now() }),
};

/** Decide about one prompt the hook handed over. `resent` is the terminal's (and is cleared when used). */
export async function answerPrompt(
	request: string,
	config: VertermConfig,
	resent: { current: Resend | null },
	judging: PromptJudging | null,
	startedAt = Date.now(),
): Promise<PromptAnswer> {
	let input: { prompt?: unknown; cwd?: unknown; session_id?: unknown };
	try {
		input = JSON.parse(request) as typeof input;
	} catch {
		return pass("読み取れない依頼");
	}
	if (typeof input.prompt !== "string") return pass("本文がない");
	const prompt = input.prompt;
	const pending = resent.current && resent.current.until > Date.now() ? resent.current.prompt : null;
	const skip = skipJudging(prompt, config.queue.directMinChars, pending);
	if (pending !== null && sameText(prompt, pending)) resent.current = null;
	if (skip) return pass(skip);
	// While a stopped prompt is still being sent again, nothing else is stopped: whatever arrives
	// meanwhile (the resent text changed on the way, or the user typing) goes through, so the
	// model is never switched back and forth.
	if (pending !== null) return pass("送り直しの途中");
	if (!config.queue.directJudge) return pass("オフ");
	if (!judging) return pass("見本の表示中");
	const cwd = typeof input.cwd === "string" ? input.cwd : "";
	const session = typeof input.session_id === "string" && /^[A-Za-z0-9-]{1,80}$/.test(input.session_id) ? input.session_id : null;
	let verdict: TaskVerdict;
	try {
		verdict = await judging.judge(prompt, config);
	} catch (error) {
		return pass(`判定に失敗: ${error instanceof Error ? error.message : String(error)}`);
	}
	const current = cwd.startsWith("/") ? await judging.currentModel(cwd, session) : null;
	// The hook waits 30 s and then sends the prompt as it is: an answer after that would send it twice.
	if (Date.now() - startedAt > ANSWER_WITHIN_MS) return { reply: null, resend: null, note: "時間切れ" };
	const target = switchTo(verdict.model, current);
	if (!target) return pass(current?.id ? `${verdict.model} のまま` : "今のモデルが分からない（ステータスラインが未登録）");
	resent.current = { prompt, until: Date.now() + RESEND_MS };
	const reason = verdict.reasons.model || "判定による";
	return {
		reply: JSON.stringify({ decision: "block", reason: `verTerm: ${target} に切り替えてから送り直します（${reason}）` }),
		resend: { prompt, model: target, reason },
		note: `${target} に切り替え`,
	};
}

/** Read the hook's request; null for an id that is not one of ours or a missing file. */
export function readPromptRequest(id: string, dir = PROMPT_JUDGE): string | null {
	if (!REQUEST_ID.test(id)) return null;
	try {
		return readFileSync(join(dir, `${id}.req`), "utf8");
	} catch {
		return null;
	}
}

/** Is the hook still waiting for this answer? It removes its request when it gives up. */
export function promptRequestWaiting(id: string, dir = PROMPT_JUDGE): boolean {
	return REQUEST_ID.test(id) && existsSync(join(dir, `${id}.req`));
}

/** Hand the answer to the waiting hook, whole (it reads the file as soon as it exists). True if the hook was still there to read it. */
export function writePromptReply(id: string, reply: string, dir = PROMPT_JUDGE): boolean {
	if (!REQUEST_ID.test(id)) return false;
	try {
		const temporary = join(dir, `${id}.tmp`);
		writeFileSync(temporary, reply, { mode: 0o600 });
		renameSync(temporary, join(dir, `${id}.res`));
		// The hook may have given up in between: then nobody reads it.
		if (!existsSync(join(dir, `${id}.req`))) {
			rmSync(join(dir, `${id}.res`), { force: true });
			return false;
		}
		return true;
	} catch (error) {
		console.error("[verterm] could not answer the prompt hook:", error);
		return false;
	}
}
