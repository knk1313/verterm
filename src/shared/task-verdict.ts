// Reading the task queue's judge reply (src/bun/task-judge.ts). Shared so the
// in-app smoke test can check it without running a model.

import { skillCommand, TASK_CONTEXTS, TASK_MODELS, type TaskContext, type TaskModel, type TaskVerdict } from "./config";

const oneLine = (value: unknown) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 200) : "");

/**
 * The verdict in the judge's reply (the JSON may be wrapped in text or a code
 * fence). Unknown values fall back to the safe side: the default model, a
 * fresh context only when nothing came before, and no skill unless it is one
 * of the listed commands. Throws when there is no JSON at all.
 */
export function parseVerdict(reply: string, skills: string[], fallbackModel: TaskModel, hasPrevious: boolean): TaskVerdict {
	const start = reply.indexOf("{");
	const end = reply.lastIndexOf("}");
	if (start < 0 || end <= start) throw new Error("判定の応答に JSON がありません");
	const raw = JSON.parse(reply.slice(start, end + 1)) as Record<string, unknown>;
	const model = TASK_MODELS.includes(raw.model as TaskModel) ? (raw.model as TaskModel) : fallbackModel;
	const context = TASK_CONTEXTS.includes(raw.context as TaskContext) ? (raw.context as TaskContext) : hasPrevious ? "continue" : "clear";
	const commands = skills.map(skillCommand);
	const skill = typeof raw.skill === "string" && commands.includes(raw.skill.trim()) ? raw.skill.trim() : null;
	const reasons = (raw.reasons ?? {}) as Record<string, unknown>;
	return { model, context, skill, reasons: { model: oneLine(reasons.model), context: oneLine(reasons.context), skill: oneLine(reasons.skill) } };
}

