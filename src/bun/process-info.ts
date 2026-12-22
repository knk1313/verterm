// What is running inside each terminal: foreground command, coding agent,
// working directory, listening ports. Gathered with `ps` and `lsof`.
//
// CROSS-PLATFORM NOTE: macOS / Linux only. On Windows this returns nothing:
// there is no cheap equivalent of a tty's foreground process group, so the
// sidebar shows no process / agent / port info there, and the working
// directory is only known if the shell reports it (OSC 7 or OSC 9;9).

import { basename } from "node:path";
import { runCommand } from "./run";
import { parseLsof } from "../shared/lsof-name";

export interface ProcessInfo {
	cwd: string | null;
	/** Foreground command name, null when the shell itself is in the foreground. */
	foreground: string | null;
	/** The foreground process group (each command gets its own), null when the shell itself is in the foreground. */
	group: number | null;
	agent: string | null;
	ports: number[];
}

/** CLI coding agents recognised by process name. */
const AGENTS = /^(claude|codex|aider|gemini|agy|antigravity|opencode|amp|cursor-agent|goose|copilot)$/i;

export const processInfoSupported = process.platform !== "win32";

// A missing tool or a hung `lsof` (e.g. an unresponsive network mount)
// degrades to "unknown" instead of stalling the terminals' status updates.
const run = async (command: string[]) => (await runCommand(command, { timeoutMs: 5000 })).stdout;

/**
 * Inspect the given shell pids. The working directory is looked up only for
 * `cwdPids` (the others get cwd null), and `withPorts` is separate because
 * listing sockets is the slow part and ports change rarely. Each is a
 * process started, so a lookup nobody needs is left out.
 */
export async function inspectShells(shellPids: number[], withPorts: boolean, cwdPids: number[] = shellPids): Promise<Map<number, ProcessInfo>> {
	const result = new Map<number, ProcessInfo>();
	if (!processInfoSupported || shellPids.length === 0) return result;

	const [psOut, cwdOut, portOut] = await Promise.all([
		run(["ps", "-axo", "pid=,ppid=,tpgid=,comm="]),
		cwdPids.length > 0 ? run(["lsof", "-a", "-d", "cwd", "-Fpn", "-p", cwdPids.join(",")]) : Promise.resolve(""),
		withPorts ? run(["lsof", "-nP", "-iTCP", "-sTCP:LISTEN", "-Fpn"]) : Promise.resolve(""),
	]);

	const rows = new Map<number, { ppid: number; tpgid: number; name: string }>();
	const children = new Map<number, number[]>();
	for (const line of psOut.split("\n")) {
		const match = line.match(/^\s*(\d+)\s+(\d+)\s+(-?\d+)\s+(.+)$/);
		if (!match) continue;
		const pid = Number(match[1]);
		const ppid = Number(match[2]);
		// Login shells show up as "-zsh".
		rows.set(pid, { ppid, tpgid: Number(match[3]), name: basename(match[4]!.trim()).replace(/^-/, "") });
		// Appended in place: copying the list for each child was quadratic for a parent of many (launchd).
		const siblings = children.get(ppid);
		if (siblings) siblings.push(pid);
		else children.set(ppid, [pid]);
	}
	const cwds = parseLsof(cwdOut);
	const listeners = parseLsof(portOut);

	for (const shell of shellPids) {
		const row = rows.get(shell);
		// Not listed: `ps` failed or timed out (a busy machine), or the shell is gone. Nothing is said
		// about it then, so the caller keeps what it knew: an answer made of nothing read as "back at
		// the prompt, no agent", and dropped the agent's state and the conversation to resume.
		if (!row) continue;
		const descendants: number[] = [];
		for (const queue = [...(children.get(shell) ?? [])]; queue.length > 0; ) {
			const pid = queue.pop()!;
			descendants.push(pid);
			queue.push(...(children.get(pid) ?? []));
		}
		const leader = row.tpgid > 0 && row.tpgid !== shell ? rows.get(row.tpgid) : undefined;
		const ports = new Set<number>();
		for (const pid of descendants) {
			for (const name of listeners.get(pid) ?? []) {
				const port = Number(name.slice(name.lastIndexOf(":") + 1));
				if (Number.isInteger(port) && port > 0) ports.add(port);
			}
		}
		result.set(shell, {
			cwd: cwds.get(shell)?.[0] ?? null,
			foreground: leader?.name ?? null,
			group: leader ? row.tpgid : null,
			agent: descendants.map((pid) => rows.get(pid)?.name ?? "").find((name) => AGENTS.test(name)) ?? null,
			ports: [...ports].sort((a, b) => a - b),
		});
	}
	return result;
}
