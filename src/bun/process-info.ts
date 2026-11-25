// What is running inside each terminal: foreground command, coding agent,
// working directory, listening ports. Gathered with `ps` and `lsof`.
//
// CROSS-PLATFORM NOTE: macOS / Linux only. On Windows this returns nothing:
// there is no cheap equivalent of a tty's foreground process group, so the
// sidebar shows no process / agent / port info there, and the working
// directory is only known if the shell reports it (OSC 7 or OSC 9;9).

import { basename } from "node:path";

export interface ProcessInfo {
	cwd: string | null;
	/** Foreground command name, null when the shell itself is in the foreground. */
	foreground: string | null;
	agent: string | null;
	ports: number[];
}

/** CLI coding agents recognised by process name. */
const AGENTS = /^(claude|codex|aider|gemini|opencode|amp|cursor-agent|goose|copilot)$/i;

export const processInfoSupported = process.platform !== "win32";

async function run(command: string[]): Promise<string> {
	try {
		const proc = Bun.spawn(command, { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
		const text = await new Response(proc.stdout).text();
		await proc.exited;
		return text;
	} catch {
		return ""; // tool missing: degrade to "unknown"
	}
}

/** Parse `lsof -F pn` output into pid -> names. */
function parseLsof(output: string): Map<number, string[]> {
	const byPid = new Map<number, string[]>();
	let pid = 0;
	for (const line of output.split("\n")) {
		if (line.startsWith("p")) pid = Number(line.slice(1));
		else if (line.startsWith("n") && pid) byPid.set(pid, [...(byPid.get(pid) ?? []), line.slice(1)]);
	}
	return byPid;
}

/**
 * Inspect the given shell pids. `withPorts` is separate because listing
 * sockets is the slow part and ports change rarely.
 */
export async function inspectShells(shellPids: number[], withPorts: boolean): Promise<Map<number, ProcessInfo>> {
	const result = new Map<number, ProcessInfo>();
	if (!processInfoSupported || shellPids.length === 0) return result;

	const [psOut, cwdOut, portOut] = await Promise.all([
		run(["ps", "-axo", "pid=,ppid=,tpgid=,comm="]),
		run(["lsof", "-a", "-d", "cwd", "-Fpn", "-p", shellPids.join(",")]),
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
		children.set(ppid, [...(children.get(ppid) ?? []), pid]);
	}
	const cwds = parseLsof(cwdOut);
	const listeners = parseLsof(portOut);

	for (const shell of shellPids) {
		const row = rows.get(shell);
		const descendants: number[] = [];
		for (const queue = [...(children.get(shell) ?? [])]; queue.length > 0; ) {
			const pid = queue.pop()!;
			descendants.push(pid);
			queue.push(...(children.get(pid) ?? []));
		}
		const leader = row && row.tpgid > 0 && row.tpgid !== shell ? rows.get(row.tpgid) : undefined;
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
			agent: descendants.map((pid) => rows.get(pid)?.name ?? "").find((name) => AGENTS.test(name)) ?? null,
			ports: [...ports].sort((a, b) => a - b),
		});
	}
	return result;
}
