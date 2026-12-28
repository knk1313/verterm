// One line on what a Claude Code session is asking for or last said, read from
// its transcript (~/.claude/projects/<project>/<session>.jsonl). The agent's
// hook passes the transcript's path along with its state (see agent-hooks.ts
// and osc.ts); this turns the end of that file into, for example,
// "Bash(bun run build) の実行を許可しますか" or the first line of the last reply.
//
// The path arrives in terminal output, which any program can print, so it is
// only followed into Claude Code's own projects folder, and only to a regular
// .jsonl file there. From here only a short line of text leaves; the conversation
// view (agent-conversation.ts) reads the same trusted files in full.
//
// POSIX only: the hook script that sends the path is not installed on Windows
// (see agent-hooks.ts), and osc.ts drops paths that do not start with "/".

import { constants } from "node:fs";
import { type FileHandle, open, readdir, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, sep } from "node:path";
import { CLAUDE_HOME } from "./claude-code";
import { folderFromShell } from "./path-env";

/** How much of the end of the transcript is read: enough for the last turn. */
const TAIL_BYTES = 256 * 1024;
/** Longest line handed to the view (the sidebar shows two lines of it at most). */
const MAX_LENGTH = 160;

type Block = { type?: unknown; text?: unknown; id?: unknown; name?: unknown; input?: unknown; tool_use_id?: unknown };
type Entry = { type?: unknown; isSidechain?: unknown; isMeta?: unknown; message?: { content?: unknown } };

/** A line of what the agent says, and whether it is asking to be allowed to do something. */
export interface AgentDetail {
	text: string;
	asking: boolean;
}

/** Claude Code's projects folders: $CLAUDE_CONFIG_DIR's (this app's, or the shell's), and ~/.claude's. */
async function projectRoots(): Promise<string[]> {
	const custom = [process.env.CLAUDE_CONFIG_DIR, await folderFromShell("CLAUDE_CONFIG_DIR")].filter(
		(dir): dir is string => typeof dir === "string" && isAbsolute(dir),
	);
	return [...new Set([...custom.map((dir) => join(dir, "projects")), join(CLAUDE_HOME, "projects")])];
}

/** The real path of `path` if it is a transcript inside a projects folder, else null. */
export async function trustedTranscript(path: string): Promise<string | null> {
	if (!isAbsolute(path) || !path.endsWith(".jsonl")) return null;
	const real = await realpath(path).catch(() => null);
	if (!real?.endsWith(".jsonl")) return null;
	for (const root of await projectRoots()) {
		const realRoot = await realpath(root).catch(() => null);
		if (realRoot && real.startsWith(realRoot + sep)) return real;
	}
	return null;
}

/** The transcript of Claude Code's session `id` (a checked AGENT_SESSION_ID), wherever its project's folder is; the last written if copied. */
export async function transcriptOf(id: string): Promise<string | null> {
	const found: { path: string; at: number }[] = [];
	for (const root of await projectRoots()) {
		for (const folder of await readdir(root).catch(() => [])) {
			const path = join(root, folder, `${id}.jsonl`);
			const at = await stat(path).then((info) => info.mtimeMs, () => null);
			if (at !== null) found.push({ path, at });
		}
	}
	return found.sort((a, b) => b.at - a.at)[0]?.path ?? null;
}

/** Open the transcript at `path` to read it; null if it is not the regular file `path` named a moment ago. The caller closes it. */
export async function openRegular(path: string): Promise<{ file: FileHandle; size: number } | null> {
	const before = await stat(path);
	if (!before.isFile()) return null; // a pipe or a device would block or never end
	// O_NONBLOCK: should a pipe be swapped in meanwhile, opening it does not wait for a writer.
	const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
	const opened = await file.stat().catch(() => null);
	// What was opened is what was checked (not something swapped in after the check).
	if (!opened?.isFile() || opened.ino !== before.ino || opened.dev !== before.dev) {
		await file.close();
		return null;
	}
	return { file, size: opened.size };
}

/** The last `TAIL_BYTES` of the file, split into whole lines; null if it cannot be opened as above. */
async function tailLines(path: string): Promise<string[] | null> {
	const found = await openRegular(path);
	if (!found) return null;
	const { file, size } = found;
	try {
		const length = Math.min(size, TAIL_BYTES);
		const buffer = Buffer.alloc(length);
		await file.read(buffer, 0, length, size - length);
		const lines = buffer.toString("utf8").split("\n");
		if (length < size) lines.shift(); // started mid-line
		return lines;
	} finally {
		await file.close();
	}
}

/** Collapse whitespace and cut to MAX_LENGTH characters. */
function oneLine(text: string, max = MAX_LENGTH): string {
	const flat = text.replace(/\s+/g, " ").trim();
	const chars = [...flat];
	return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : flat;
}

/**
 * The first line of a reply that says something, without Markdown marks.
 * A heading ("## 結果") says little on its own: the first line under one wins,
 * and a heading is used only when there is nothing else.
 */
function firstLine(text: string): string | null {
	let heading: string | null = null;
	for (const raw of text.split("\n")) {
		if (/^\s*```/.test(raw)) break; // code follows: not a sentence
		const isHeading = /^\s*#{1,6}\s/.test(raw);
		const line = raw
			.replace(/^\s*(?:#{1,6}\s+|[-*+>]\s+|\d+[.)]\s+)/, "")
			.replace(/\*\*|__|`/g, "")
			.trim();
		if (!line || /^[-=*_|:\s]+$/.test(line)) continue; // blank, a rule, a table border
		if (!isHeading) return oneLine(line);
		heading ??= line;
	}
	return heading ? oneLine(heading) : null;
}

/** "Bash(npm test) の実行を許可しますか", or the question an asking tool puts. */
export function describeToolUse(name: string, input: unknown): string {
	const fields = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
	if (name === "AskUserQuestion") {
		const questions = fields.questions;
		const first = Array.isArray(questions) ? (questions[0] as { question?: unknown } | undefined)?.question : undefined;
		if (typeof first === "string" && first.trim()) return oneLine(first);
	}
	if (name === "ExitPlanMode") return "計画を承認しますか";
	const pick = (["command", "file_path", "notebook_path", "path", "url", "pattern", "query", "description"] as const)
		.map((key) => [key, fields[key]] as const)
		.find(([, value]) => typeof value === "string" && value.trim());
	const argument = pick ? (pick[0].endsWith("path") ? basename(pick[1] as string) : (pick[1] as string)) : "";
	return `${oneLine(`${name}(${oneLine(argument, 80)})`, MAX_LENGTH - 12)} の実行を許可しますか`;
}

const blocksOf = (entry: Entry): Block[] => {
	const content = entry.message?.content;
	if (typeof content === "string") return [{ type: "text", text: content }];
	return Array.isArray(content) ? (content as Block[]) : [];
};

/**
 * What the transcript's last turn comes to, for an agent in `state`:
 * waiting -> the tool call it waits to be allowed (the earliest one not yet
 * answered), else its last words (Claude Code also says "waiting" when a
 * session has merely sat idle); done -> the first line of its last reply.
 * Null when there is nothing to say.
 * Exported apart from the file reading so that it can be checked on its own.
 */
export function summarize(lines: string[], state: "waiting" | "done"): AgentDetail | null {
	const resolved = new Set<string>();
	let pending: AgentDetail | null = null; // walking back: the last one found is the earliest
	let said: AgentDetail | null = null;
	for (let i = lines.length - 1; i >= 0; i--) {
		let entry: Entry;
		try {
			entry = JSON.parse(lines[i]!) as Entry;
		} catch {
			continue; // a blank line, or one still being written
		}
		if (entry.isSidechain === true || entry.isMeta === true) continue; // a subagent's, or bookkeeping
		const blocks = blocksOf(entry);
		if (entry.type === "user") {
			const results = blocks.filter((block) => block.type === "tool_result");
			for (const block of results) if (typeof block.tool_use_id === "string") resolved.add(block.tool_use_id);
			if (results.length === 0) break; // the user's own prompt: the turn began here
			// Finished, yet nothing was said after the last tool's result: the reply has not
			// reached the file yet. Words from before that tool call would be stale.
			if (state === "done") return null;
			continue;
		}
		if (entry.type !== "assistant") continue;
		for (const block of [...blocks].reverse()) {
			if (state === "waiting" && block.type === "tool_use" && typeof block.name === "string" && !resolved.has(String(block.id))) {
				pending = { text: describeToolUse(block.name, block.input), asking: true };
			}
			if (!said && block.type === "text" && typeof block.text === "string") {
				const line = firstLine(block.text);
				if (line) said = { text: line, asking: false };
			}
		}
		if (state === "done" && said) return said;
	}
	return pending ?? said;
}

/** A line that starts a turn: the person's own message. (None in the lines read: the turn began before them.) */
function isPrompt(line: string): boolean {
	try {
		const entry = JSON.parse(line) as Entry;
		return entry.type === "user" && entry.isSidechain !== true && entry.isMeta !== true && !blocksOf(entry).some((block) => block.type === "tool_result");
	} catch {
		return false;
	}
}

/**
 * One line for the sidebar from the transcript at `path`, or null (not a transcript we read, or nothing to say).
 * `last`: no later look follows. A turn that then holds no call to allow and no words is one the agent merely
 * sits idle after (interrupted, a command of its own); sooner, the call may only not have been written yet.
 */
export async function transcriptDetail(path: string, state: "waiting" | "done", last = false): Promise<AgentDetail | null> {
	try {
		const trusted = await trustedTranscript(path);
		const lines = trusted ? await tailLines(trusted) : null;
		const detail = lines ? summarize(lines, state) : null;
		return detail ?? (last && lines && state === "waiting" && lines.some(isPrompt) ? { text: "", asking: false } : null);
	} catch {
		return null; // gone, unreadable: the state alone still shows
	}
}
