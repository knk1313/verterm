// What the open terminals cost: CPU and memory of each shell and everything it
// started, from one `ps` for all of them.
//
// CROSS-PLATFORM NOTE: macOS / Linux only. On Windows there is no `ps`, and the
// status bar does not show this.

import type { ResourceUsage } from "../shared/config";
import { runCommand } from "./run";

/** `shells`: each open terminal's pane id and shell pid. Null when it cannot be measured. */
export async function resourceUsage(shells: { pane: string | null; pid: number }[]): Promise<ResourceUsage | null> {
	if (process.platform === "win32") return null;
	const usage: ResourceUsage = { total: { cpu: 0, memory: 0 }, panes: {} };
	if (shells.length === 0) return usage;
	const { ok, stdout } = await runCommand(["ps", "-axo", "pid=,ppid=,pcpu=,rss="], { timeoutMs: 5000 });
	if (!ok) return null;
	const rows = new Map<number, { cpu: number; memory: number }>();
	const children = new Map<number, number[]>();
	for (const line of stdout.split("\n")) {
		// Some locales print the CPU with a decimal comma.
		const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+(?:[.,]\d+)?)\s+(\d+)/);
		if (!match) continue;
		const pid = Number(match[1]);
		const ppid = Number(match[2]);
		rows.set(pid, { cpu: Number(match[3]!.replace(",", ".")), memory: Number(match[4]) * 1024 });
		const siblings = children.get(ppid);
		if (siblings) siblings.push(pid);
		else children.set(ppid, [pid]);
	}
	/** A process is counted once, also when one terminal runs inside another. */
	const counted = new Set<number>();
	for (const { pane, pid } of shells) {
		const sum = { cpu: 0, memory: 0 };
		for (const queue = [pid]; queue.length > 0; ) {
			const next = queue.pop()!;
			const row = rows.get(next);
			if (!row || counted.has(next)) continue;
			counted.add(next);
			sum.cpu += row.cpu;
			sum.memory += row.memory;
			queue.push(...(children.get(next) ?? []));
		}
		usage.total.cpu += sum.cpu;
		usage.total.memory += sum.memory;
		if (pane) usage.panes[pane] = sum;
	}
	return usage;
}
