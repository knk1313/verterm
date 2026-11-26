// The Codex CLI's own configuration file ($CODEX_HOME/config.toml, ~/.codex
// by default). verTerm edits it only on the user's request, to register its
// hook script (see agent-hooks.ts).
//
// The file belongs to another tool and is written by hand, comments and all,
// so verTerm never rewrites it from a parsed copy. It changes the text of one
// top-level key and then parses the result: unless everything else reads back
// exactly as before, nothing is written. The rest of the safety net is the
// one Claude Code's settings get (see claude-code.ts): a file that cannot be
// read or parsed is left alone, the original is kept once as
// config.toml.verterm-backup, the new text goes to a temporary file that is
// renamed over the old one, and a symbolic link (dotfiles) stays a link.

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { folderFromShell } from "./path-env";

/**
 * Where Codex keeps its settings: $CODEX_HOME (this app's, else the one the
 * user's shell sets, which is what Codex started in a verTerm terminal sees),
 * else ~/.codex.
 */
export async function codexHome(): Promise<string> {
	const own = process.env.CODEX_HOME;
	if (own && isAbsolute(own)) return own;
	return (await folderFromShell("CODEX_HOME")) ?? join(homedir(), ".codex");
}

const errorCode = (error: unknown) => (error as { code?: unknown } | null)?.code;

/** The file's text ("" if there is none), or null if it is there but cannot be read. */
export async function readText(path: string): Promise<string | null> {
	try {
		return await readFile(path, "utf8");
	} catch (error) {
		return errorCode(error) === "ENOENT" ? "" : null;
	}
}

/** The parsed file, or null if it is not TOML. */
export function parseToml(text: string): Record<string, unknown> | null {
	try {
		return Bun.TOML.parse(text) as Record<string, unknown>;
	} catch {
		return null;
	}
}

/** True if `value` is a list of strings (the shape of `notify`). */
export const isArgv = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");

/** JSON with the keys of every table in order, so that two parses can be compared. */
function canonical(value: unknown): string {
	return JSON.stringify(value, (_, item: unknown) =>
		item && typeof item === "object" && !Array.isArray(item) && !(item instanceof Date)
			? Object.fromEntries(Object.entries(item).filter(([, each]) => each !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
			: item,
	);
}

/** A TOML basic string. JSON's escapes are all valid in TOML; only DEL needs one of its own. */
const tomlString = (value: string) => JSON.stringify(value).replaceAll("\x7f", "\\u007f");

/**
 * Where the value of the top-level `key` starts and ends in `text` (the whole
 * `key = value` line(s), with any comment after it), or null if the key is not
 * set before the first table. A value may run over several lines (an array).
 */
function topLevelAssignment(text: string, key: string): { start: number; end: number } | null {
	const assignment = new RegExp(`^[ \\t]*(?:${key}|"${key}"|'${key}')[ \\t]*=`, "m");
	const header = /^[ \t]*\[/m.exec(text);
	const found = assignment.exec(text);
	if (!found || (header && header.index < found.index)) return null;
	let depth = 0;
	let at = found.index + found[0].length;
	for (; at < text.length; at++) {
		const char = text[at]!;
		if (char === "#") {
			// A comment runs to the end of the line.
			while (at < text.length && text[at] !== "\n") at++;
		}
		if (text[at] === "\n" || at >= text.length) {
			if (depth === 0) break;
			continue;
		}
		if (char === "[" || char === "{") depth++;
		else if (char === "]" || char === "}") depth--;
		else if (char === '"' || char === "'") {
			// Strings: skip to the closing quote (basic strings have escapes; literal strings do not).
			const triple = text.startsWith(char.repeat(3), at);
			const close = triple ? char.repeat(3) : char;
			at += close.length;
			while (at < text.length && !text.startsWith(close, at)) at += char === '"' && text[at] === "\\" ? 2 : 1;
			at += close.length - 1;
		}
	}
	return { start: found.index, end: Math.min(at + 1, text.length) };
}

/**
 * `text` with the top-level `key` set to the list `value`, the rest of the
 * file unchanged; `comment` goes on the line above it. Throws an Error with a
 * user-facing message unless every other setting reads back exactly as before.
 */
export function setTopLevelList(text: string, key: string, value: string[], comment: string): string {
	const before = parseToml(text);
	if (!before) throw new Error("config.toml を読み取れません。手で登録してください");
	const line = `${comment.split("\n").map((each) => `# ${each}\n`).join("")}${key} = [${value.map(tomlString).join(", ")}]\n`;
	const old = topLevelAssignment(text, key);
	let next: string;
	if (old) {
		next = text.slice(0, old.start) + line + text.slice(old.end);
	} else {
		// A new top-level key goes before the first table, or at the end of a file without one.
		const header = /^[ \t]*\[/m.exec(text);
		const at = header ? header.index : text.length;
		const head = text.slice(0, at);
		next = head + (head && !head.endsWith("\n") ? "\n" : "") + line + (header ? "\n" : "") + text.slice(at);
	}
	const after = parseToml(next);
	const others = (table: Record<string, unknown>) => canonical({ ...table, [key]: undefined });
	if (!after || canonical(after[key]) !== canonical(value) || others(after) !== others(before)) {
		throw new Error("config.toml を安全に書き換えられません。手で登録してください");
	}
	return next;
}
