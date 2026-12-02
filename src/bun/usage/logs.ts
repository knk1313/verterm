// Reading the session logs the coding agents leave on this machine (JSON lines).

import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export interface LogFile {
	path: string;
	mtimeMs: number;
	size: number;
}

/** Files under `dir` (recursively) modified after `since`, newest first. */
export async function recentFiles(dir: string, since: number, matches: (name: string) => boolean, depth = 5): Promise<LogFile[]> {
	const found: LogFile[] = [];
	const walk = async (current: string, left: number) => {
		const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
		await Promise.all(
			entries.map(async (entry) => {
				const path = join(current, entry.name);
				if (entry.isDirectory()) {
					if (left > 0) await walk(path, left - 1);
				} else if (matches(entry.name)) {
					const info = await stat(path).catch(() => null);
					if (info && info.mtimeMs >= since) found.push({ path, mtimeMs: info.mtimeMs, size: info.size });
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

/**
 * Like eachJsonLine, from byte `start` on, and only whole lines (ending in a
 * newline): a line still being written is left for the next read. Returns
 * the byte just after the last whole line, where the next read starts.
 */
export async function eachJsonLineFrom(path: string, start: number, needle: string, visit: (value: Record<string, unknown>) => void): Promise<number> {
	let next = start;
	let rest: Buffer = Buffer.alloc(0);
	for await (const chunk of createReadStream(path, { start })) {
		const buffer = rest.length > 0 ? Buffer.concat([rest, chunk as Buffer]) : (chunk as Buffer);
		let from = 0;
		for (let end = buffer.indexOf(10, from); end !== -1; end = buffer.indexOf(10, from)) {
			const line = buffer.toString("utf8", from, end);
			next += end + 1 - from;
			from = end + 1;
			if (!line.includes(needle)) continue; // skip the parse for the bulk of the log
			try {
				visit(JSON.parse(line) as Record<string, unknown>);
			} catch {
				// not JSON: skip it, as eachJsonLine does
			}
		}
		rest = buffer.subarray(from);
	}
	return next;
}

/**
 * What was found in a set of growing logs, kept between reads: a file that
 * grew is read from where the last read stopped, one that shrank (rewritten)
 * from the start, one that did not change not at all.
 */
export function growingLogs<T>(needle: string, pick: (value: Record<string, unknown>) => T | null) {
	const known = new Map<string, { size: number; next: number; found: T[] }>();
	let bytesRead = 0;
	let opens = 0;
	return {
		async read(file: { path: string; size: number }): Promise<T[]> {
			let entry = known.get(file.path);
			if (!entry || file.size < entry.next) {
				entry = { size: 0, next: 0, found: [] };
				known.set(file.path, entry);
			}
			if (file.size !== entry.size) {
				const from = entry.next;
				const found = entry.found;
				bytesRead += Math.max(0, file.size - from);
				opens++;
				try {
					entry.next = await eachJsonLineFrom(file.path, from, needle, (value) => {
						const picked = pick(value);
						if (picked !== null) found.push(picked);
					});
					entry.size = file.size;
				} catch {
					// Stopped part way: start over next time rather than count lines twice.
					known.delete(file.path);
				}
			}
			return entry.found;
		},
		/** Forget the files not in `paths` (too old to count, or gone). */
		keepOnly(paths: Set<string>) {
			for (const path of known.keys()) if (!paths.has(path)) known.delete(path);
		},
		/** Bytes read so far (for tests). */
		bytesRead: () => bytesRead,
		/** Times a log was opened and read (for tests). */
		opens: () => opens,
	};
}
