// Shows the agents running in verTerm's terminals on the claude-pets desktop pet
// (knk1313/claude-pets): each terminal whose agent reports a state through
// verTerm's hook (OSC 7777, see agent-hooks.ts) gets a state file in the pet's
// folder, in the format the pet reads (claude-pets' docs/state-contract.md,
// version 1). The pet shows the most urgent state of all its files.
//
// Claude Code and OpenCode write their own, finer state files through
// claude-pets' hooks and plugin, so their reports are left out here (a second,
// coarser file for the same conversation would compete with theirs). What is
// left is the agents the pet cannot hear by itself, Codex CLI first of all.
//
// Nothing is written unless the pet is installed: its sessions folder must
// exist. The folder is $CLAUDE_PETS_STATE_DIR (as for the pet), or else
// ~/Library/Application Support/claude-pets on macOS; elsewhere only the
// variable turns this on (the pet is a macOS app).

import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentState, TerminalStatus } from "../shared/config";

/** Agents whose state files claude-pets writes itself. */
export const PET_COVERED_AGENTS = ["claude", "opencode"];

/** File names of verTerm's own state files start with this, then the writing process's id. */
const PREFIX = "verterm-";
const OWN_FILE = /^verterm-(\d+)-.*\.json$/;

/** True if a process `pid` runs (EPERM: it runs as another user). */
function running(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** The pet's folder, or null if nothing should be written. */
export function petsBaseDir(env: Record<string, string | undefined> = process.env, platform = process.platform, home = homedir()): string | null {
	const configured = env.CLAUDE_PETS_STATE_DIR;
	if (configured) return configured;
	return platform === "darwin" ? join(home, "Library", "Application Support", "claude-pets") : null;
}

export interface PetFile {
	version: 1;
	session_id: string;
	state: "work" | "perm" | "done" | "end";
	work_kind: "misc" | null;
	then: "idle" | null;
	state_since: number;
	updated_at: number;
	event: string;
	cwd: string | null;
	pending_tools: string[];
}

/** The pet's state for an agent's report: running is work (no tool is known), waiting is a permission or question. */
export function petState(state: AgentState["state"]): Pick<PetFile, "state" | "work_kind" | "then"> {
	if (state === "running") return { state: "work", work_kind: "misc", then: null };
	if (state === "waiting") return { state: "perm", work_kind: null, then: null };
	return { state: "done", work_kind: null, then: "idle" };
}

/** A key usable as the file name (the contract's rule for session keys). */
const safeKey = (key: string) => (/^[A-Za-z0-9_-]{1,100}$/.test(key) ? key : null);

/** Keeps one state file per terminal in the pet's folder, mirroring the terminal's reported agent state. */
export class PetMirror {
	/** What each terminal's file says now (state and since), so unchanged statuses write nothing, and its session id. */
	private written = new Map<string, { mark: string; session: string }>();

	constructor(
		private readonly baseDir: string | null,
		private readonly now = () => Date.now(),
	) {}

	private get sessionsDir() {
		return this.baseDir ? join(this.baseDir, "sessions") : null;
	}

	/** A key for a terminal: this process's id and its pane id when that can name a file, else a new random one. */
	key(pane: string | null): string {
		return `${PREFIX}${process.pid}-${safeKey(pane ?? "") ?? crypto.randomUUID()}`;
	}

	/**
	 * Remove verTerm's files whose writer is gone: at launch, those an earlier run left
	 * (another verTerm still running keeps its own); with `own`, at quit, this run's.
	 */
	removeLeftovers(own = false) {
		const dir = this.sessionsDir;
		if (!dir || !existsSync(dir)) return;
		try {
			for (const name of readdirSync(dir)) {
				if (!name.startsWith(PREFIX) || !name.endsWith(".json")) continue;
				const pid = Number(OWN_FILE.exec(name)?.[1] ?? 0);
				const gone = own ? pid === process.pid : pid !== process.pid && (pid === 0 || !running(pid));
				if (gone) rmSync(join(dir, name), { force: true });
			}
		} catch (error) {
			console.error("[verterm] could not tidy the pet's state files:", error);
		}
	}

	/** Bring the terminal's file in line with its status (called on every status change). */
	mirror(key: string, status: Pick<TerminalStatus, "agentState" | "agentSession" | "cwdPath">) {
		const reported = status.agentState;
		if (!reported || PET_COVERED_AGENTS.includes(reported.agent)) {
			this.end(key, reported ? `${reported.agent}:covered` : "gone", status.cwdPath);
			return;
		}
		const mark = `${reported.agent}:${reported.state}:${reported.since}`;
		if (this.written.get(key)?.mark === mark) return;
		const session = status.agentSession?.agent === reported.agent ? status.agentSession.id : key;
		if (this.write(key, { session_id: session, ...petState(reported.state), state_since: reported.since, event: `verterm:${reported.agent}:${reported.state}`, cwd: status.cwdPath })) {
			this.written.set(key, { mark, session });
		}
	}

	/** The terminal closed, or its agent is gone: an end clip, then the pet drops the file. */
	end(key: string, why = "closed", cwd: string | null = null) {
		const previous = this.written.get(key);
		if (previous !== undefined && previous.mark !== "end") {
			this.write(key, { session_id: previous.session, state: "end", work_kind: null, then: null, state_since: this.now(), event: `verterm:${why}`, cwd });
		}
		// A closed terminal writes no more: forget it, so opening and closing tabs does not grow the map.
		if (why === "closed") this.written.delete(key);
		else if (previous !== undefined) this.written.set(key, { mark: "end", session: previous.session });
	}

	private write(key: string, fields: Omit<PetFile, "version" | "updated_at" | "pending_tools">): boolean {
		const dir = this.sessionsDir;
		if (!dir || !existsSync(dir)) return false;
		const file: PetFile = { version: 1, ...fields, updated_at: this.now(), pending_tools: [] };
		const path = join(dir, `${key}.json`);
		const temp = join(dir, `.${key}.${process.pid}.tmp`);
		try {
			writeFileSync(temp, JSON.stringify(file));
			renameSync(temp, path);
			return true;
		} catch (error) {
			rmSync(temp, { force: true });
			console.error("[verterm] could not write the pet's state file:", error);
			return false;
		}
	}
}

/** Smoke runs: the pet's folder in the run's made-up home, with its sessions folder (as if the pet were installed). */
export function smokePetsDir(home: string): string {
	const dir = join(home, "claude-pets");
	mkdirSync(join(dir, "sessions"), { recursive: true });
	return dir;
}
