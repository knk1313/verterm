// Reading the session logs the coding agents leave on this machine (JSON lines).

import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

/** Files under `dir` (recursively) modified after `since`, newest first. */
export async function recentFiles(dir: string, since: number, matches: (name: string) => boolean, depth = 5): Promise<{ path: string; mtimeMs: number }[]> {
	const found: { path: string; mtimeMs: number }[] = [];
	const walk = async (current: string, left: number) => {
		const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
		await Promise.all(
			entries.map(async (entry) => {
				const path = join(current, entry.name);
				if (entry.isDirectory()) {
					if (left > 0) await walk(path, left - 1);
				} else if (matches(entry.name)) {
					const info = await stat(path).catch(() => null);
					if (info && info.mtimeMs >= since) found.push({ path, mtimeMs: info.mtimeMs });
				}
			}),
		);
	};
	await walk(dir, depth);
	return found.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** Visit every line of a JSON-lines file that contains `needle`, parsed. */
export async function eachJsonLine(path: string, needle: string, visit: (value: Record<string, unknown>) => void) {
	const lines = createInterface({ input: createReadStream(path, "utf8"), crlfDelay: Number.POSITIVE_INFINITY });
	for await (const line of lines) {
		if (!line.includes(needle)) continue; // skip the parse for the bulk of the log
		try {
			visit(JSON.parse(line) as Record<string, unknown>);
		} catch {
			// a line still being written
		}
	}
}
