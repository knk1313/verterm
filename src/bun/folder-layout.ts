// A folder's own layout and commands, set by hand:
//
//   <folder>/.verterm/layout.json  shared with everyone who has the folder (a repository)
//   ~/.verterm/layouts.json        the user's own, by folder path
//
// Both hold { "layout": FolderLayoutSpec, "commands": [{ "name", "command" }] }.
// Opening the folder opens its layout (the user's own first) and runs each
// terminal's command. A folder's own file may come from anyone (a cloned
// repository), so its commands run only once the user has approved that very
// content: ~/.verterm/trusted-layouts.json keeps the approved file's hash per
// folder, and a changed file asks again.
//
// `pristine` (smoke runs) keeps the user's files and approvals in memory only.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type { FolderCommand, FolderLayoutInfo, FolderLayoutSource, LayoutState, TabState } from "../shared/config";
import { writeFileAtomic } from "./settings";
import { VERTERM_HOME } from "./verterm-home";

const MAX_FILE_BYTES = 64 * 1024;
const MAX_TABS = 16;
const MAX_DEPTH = 6;
const MAX_COMMANDS = 50;
const MAX_COMMAND_LENGTH = 2000;
const MAX_NAME_LENGTH = 80;
// One line of plain text, shown on the approval card as it will be typed: no control or format
// characters (zero width, direction marks, tags outside the BMP too), line or paragraph separators,
// variation selectors, or fillers that show as blank space.
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u034f\u115f\u1160\u3164\uffa0\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/u;

/** The folder's own file. */
export const folderLayoutFile = (folder: string) => join(folder, ".verterm", "layout.json");

const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");

class SpecError extends Error {}

function line(value: unknown, what: string, max: number): string {
	if (typeof value !== "string") throw new SpecError(`${what}が文字列ではありません`);
	const text = value.trim();
	if (!text) throw new SpecError(`${what}が空です`);
	if (text.length > max) throw new SpecError(`${what}が長すぎます（${max} 文字まで）`);
	if (CONTROL.test(text)) throw new SpecError(`${what}に改行や制御文字、見えない文字があります`);
	return text;
}

/** `cwd` (relative to the folder) as an absolute path inside it; throws when it is outside or missing. */
function directoryIn(folder: string, cwd: unknown): string | null {
	if (cwd === undefined || cwd === "" || cwd === ".") return null;
	if (typeof cwd !== "string" || isAbsolute(cwd) || CONTROL.test(cwd)) throw new SpecError(`cwd ${JSON.stringify(cwd)} はフォルダーからの相対パスで書いてください`);
	let base: string;
	let real: string;
	try {
		base = realpathSync(folder);
		real = realpathSync(join(folder, cwd));
	} catch {
		throw new SpecError(`cwd ${JSON.stringify(cwd)} がありません`);
	}
	const inside = relative(base, real);
	if (inside === "") return null;
	if (inside.startsWith(`..${sep}`) || inside === ".." || isAbsolute(inside)) throw new SpecError(`cwd ${JSON.stringify(cwd)} がフォルダーの外です`);
	if (!statSync(real).isDirectory()) throw new SpecError(`cwd ${JSON.stringify(cwd)} はフォルダーではありません`);
	return real;
}

/** A spec as a layout the view can restore. Throws SpecError on anything malformed. */
export function layoutFromSpec(folder: string, spec: unknown): LayoutState {
	let tabs = 0;
	let first = true;
	const node = (value: unknown, depth: number): LayoutState => {
		if (depth > MAX_DEPTH) throw new SpecError(`分割が深すぎます（${MAX_DEPTH} 段まで）`);
		if (typeof value !== "object" || value === null || Array.isArray(value)) throw new SpecError("layout の形が違います");
		const record = value as Record<string, unknown>;
		if ("tabs" in record) {
			if (!Array.isArray(record.tabs) || record.tabs.length === 0) throw new SpecError("tabs は1つ以上のタブの配列で書いてください");
			const pane: TabState[] = record.tabs.map((tab: unknown) => {
				if (++tabs > MAX_TABS) throw new SpecError(`タブが多すぎます（${MAX_TABS} 個まで）`);
				if (typeof tab !== "object" || tab === null || Array.isArray(tab)) throw new SpecError("タブの形が違います");
				const { cwd, command } = tab as Record<string, unknown>;
				const state: TabState = { kind: "terminal", cwd: directoryIn(folder, cwd) };
				if (command !== undefined) state.command = line(command, "command ", MAX_COMMAND_LENGTH);
				return state;
			});
			const focused = first;
			first = false;
			return { type: "pane", tabs: pane, active: 0, focused };
		}
		if (record.direction !== "row" && record.direction !== "column") throw new SpecError('direction は "row" か "column" で書いてください');
		const ratio = record.ratio === undefined ? 0.5 : record.ratio;
		if (typeof ratio !== "number" || !Number.isFinite(ratio)) throw new SpecError("ratio は数で書いてください");
		const a = node(record.a, depth + 1);
		const b = node(record.b, depth + 1);
		return { type: "split", direction: record.direction, ratio: Math.min(0.9, Math.max(0.1, ratio)), a, b };
	};
	return node(spec, 0);
}

function commandsFrom(value: unknown, source: FolderLayoutSource): FolderCommand[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new SpecError("commands は配列で書いてください");
	if (value.length > MAX_COMMANDS) throw new SpecError(`commands が多すぎます（${MAX_COMMANDS} 個まで）`);
	return value.map((item: unknown) => {
		if (typeof item !== "object" || item === null) throw new SpecError("commands の項目の形が違います");
		const { name, command } = item as Record<string, unknown>;
		return { name: line(name, "name ", MAX_NAME_LENGTH), command: line(command, "command ", MAX_COMMAND_LENGTH), source };
	});
}

/** Whether a layout has a terminal that runs a command. */
/** The commands a layout's terminals start with, in order. */
const commandsOf = (layout: LayoutState | null): string[] =>
	!layout
		? []
		: layout.type === "split"
			? [...commandsOf(layout.a), ...commandsOf(layout.b)]
			: layout.tabs.flatMap((tab) => (tab.kind === "terminal" && tab.command ? [tab.command] : []));

type FileContent = { layout?: unknown; commands?: unknown };

type JsonRecord = Record<string, never>;

/**
 * One of our files in ~/.verterm as it is now: read every time, since the user
 * may edit it by hand while the app runs. `broken` when it exists but is not a
 * JSON object, so that a save does not replace what they wrote.
 */
function readJsonRecord(path: string): { value: JsonRecord; broken: boolean } {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if (!existsSync(path)) return { value: {}, broken: false };
		console.error(`[verterm] cannot read ${path}:`, error);
		return { value: {}, broken: true };
	}
	try {
		const value: unknown = JSON.parse(text);
		if (typeof value === "object" && value !== null && !Array.isArray(value)) return { value: value as JsonRecord, broken: false };
	} catch {
		// reported below
	}
	console.error(`[verterm] ${path} is not a JSON object; it is ignored and not overwritten`);
	return { value: {}, broken: true };
}

export interface FolderLayoutStore {
	read(folder: string): FolderLayoutInfo;
	/** Approve the folder's file as it is now, if it still has `hash`. */
	trust(folder: string, hash: string): boolean;
	/** Write `spec` as the folder's layout, in its own file or the user's. Throws (with a message to show) when it cannot. */
	save(folder: string, target: FolderLayoutSource, spec: unknown): void;
}

export function folderLayoutStore(pristine: boolean, home = VERTERM_HOME): FolderLayoutStore {
	const personalFile = join(home, "layouts.json");
	const trustFile = join(home, "trusted-layouts.json");
	const labels = { [personalFile]: "~/.verterm/layouts.json", [trustFile]: "~/.verterm/trusted-layouts.json" };
	// A pristine run (the smoke test) leaves the user's files alone: both live in memory.
	const memory: Record<string, JsonRecord> = { [personalFile]: {}, [trustFile]: {} };
	const record = (value: unknown) => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonRecord) : {});
	const load = (path: string) => (pristine ? { value: memory[path]!, broken: false } : readJsonRecord(path));
	/** Change one folder's entry, on the file as it is just now; a file that exists but cannot be read is left as it is. */
	const update = (path: string, change: (all: Record<string, unknown>) => void) => {
		const { value, broken } = load(path);
		if (broken) throw new Error(`${labels[path]} を JSON として読めないので、上書きしません`);
		change(value);
		if (pristine) return;
		mkdirSync(home, { recursive: true });
		writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
	};

	/** The folder's own file: its text (null when there is none) and an error if it cannot be read. */
	const readOwn = (folder: string): { text: string | null; error: string | null } => {
		const path = folderLayoutFile(folder);
		try {
			const stat = statSync(path);
			if (!stat.isFile()) return { text: null, error: ".verterm/layout.json がファイルではありません" };
			if (stat.size > MAX_FILE_BYTES) return { text: null, error: ".verterm/layout.json が大きすぎます（64KB まで）" };
			return { text: readFileSync(path, "utf8"), error: null };
		} catch (error) {
			// Only a missing file is "no file": one that is there but cannot be read must not be replaced by a save.
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return { text: null, error: null };
			return { text: null, error: `.verterm/layout.json を読めません（${(error as NodeJS.ErrnoException).code ?? String(error)}）` };
		}
	};

	return {
		read(folder) {
			const errors: string[] = [];
			const parse = (content: unknown, source: FolderLayoutSource, label: string) => {
				const result: { layout: LayoutState | null; commands: FolderCommand[] } = { layout: null, commands: [] };
				if (content === undefined) return result;
				if (typeof content !== "object" || content === null || Array.isArray(content)) {
					errors.push(`${label}の形が違います`);
					return result;
				}
				const { layout, commands } = content as FileContent;
				try {
					if (layout !== undefined) result.layout = layoutFromSpec(folder, layout);
				} catch (error) {
					if (!(error instanceof SpecError)) throw error;
					errors.push(`${label}の layout: ${error.message}`);
				}
				try {
					result.commands = commandsFrom(commands, source);
				} catch (error) {
					if (!(error instanceof SpecError)) throw error;
					errors.push(`${label}の commands: ${error.message}`);
				}
				return result;
			};

			const own = readOwn(folder);
			if (own.error) errors.push(own.error);
			let ownContent: unknown;
			if (own.text !== null) {
				try {
					ownContent = JSON.parse(own.text);
				} catch {
					errors.push(".verterm/layout.json を JSON として読めません");
				}
			}
			const repo = parse(ownContent, "repo", ".verterm/layout.json ");
			const personalFileNow = load(personalFile);
			if (personalFileNow.broken) errors.push("~/.verterm/layouts.json を JSON として読めません");
			const mine = parse((personalFileNow.value as Record<string, FileContent>)[folder], "personal", "~/.verterm/layouts.json ");
			const trustFileNow = load(trustFile);
			if (trustFileNow.broken) errors.push("~/.verterm/trusted-layouts.json を JSON として読めません");
			const hash = own.text === null ? null : hashOf(own.text);
			// Everything the folder's file can run: what an approval of its content covers.
			const repoCommands = [...commandsOf(repo.layout), ...repo.commands.map((command) => command.command)];
			return {
				layout: mine.layout ?? repo.layout,
				layoutSource: mine.layout ? "personal" : repo.layout ? "repo" : null,
				commands: [...mine.commands, ...repo.commands],
				repoCommands,
				trusted: repoCommands.length === 0 || (hash !== null && (trustFileNow.value as Record<string, string>)[folder] === hash),
				hash,
				error: errors.length > 0 ? errors.join("。") : null,
			};
		},

		trust(folder, hash) {
			const own = readOwn(folder);
			if (own.text === null || hashOf(own.text) !== hash) return false;
			try {
				update(trustFile, (all) => {
					all[folder] = hash;
				});
			} catch (error) {
				// Not approved: run nothing (read() shows why).
				console.error("[verterm]", error);
				return false;
			}
			return true;
		},

		save(folder, target, spec) {
			try {
				layoutFromSpec(folder, spec);
			} catch (error) {
				if (error instanceof SpecError) throw new Error(error.message);
				throw error;
			}
			if (target === "personal") {
				update(personalFile, (all) => {
					all[folder] = { ...record(all[folder]), layout: spec };
				});
				return;
			}
			const before = this.read(folder);
			const own = readOwn(folder);
			if (own.error) throw new Error(own.error);
			let content: Record<string, unknown> = {};
			if (own.text !== null) {
				try {
					content = record(JSON.parse(own.text));
				} catch {
					throw new Error(".verterm/layout.json を JSON として読めないので、上書きしません");
				}
			}
			const text = `${JSON.stringify({ ...content, layout: spec }, null, 2)}\n`;
			const directory = join(folder, ".verterm");
			mkdirSync(directory, { recursive: true });
			// .verterm may be a link (it comes with the folder): write only when it really is inside it.
			const where = relative(realpathSync(folder), realpathSync(directory));
			if (where !== ".verterm") throw new Error(".verterm がこのフォルダーの外を指しているので、保存しません");
			// What the user just wrote is theirs to run, unless the file already held commands they had not approved.
			// Approve before writing, so that an unreadable approvals file stops the save rather than leaving it half done.
			if (own.text === null || before.trusted) {
				update(trustFile, (all) => {
					all[folder] = hashOf(text);
				});
			}
			writeFileAtomic(folderLayoutFile(folder), text);
		},
	};
}
