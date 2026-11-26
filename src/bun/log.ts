// A log file for the main process: ~/.green/logs/green.log.
//
// A packaged app started from Finder or the Start menu has no terminal, so
// everything written to the main process's console (ours and Electrobun's)
// is also appended to this file, with the time. Crashes (uncaught exceptions
// and unhandled rejections) are recorded with their stack before the process
// ends as it would have without the log.
//
// What must never reach the file: the API token (the window URL carries it as
// ?t=..., redacted below) and terminal input or output (nothing logs those).
// Smoke runs do not call initLog, so they leave ~/.green alone.

import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { formatWithOptions } from "node:util";
import { GREEN_HOME } from "./green-home";

/** When the log grows past this, it becomes green.log.1 (replacing the older one) and a new one starts. */
const MAX_BYTES = 1_000_000;

let logFile: string | null = null;

/** The token travels in URLs as ?t=<hex> (src/bun/server.ts). */
const redact = (text: string) => text.replace(/([?&]t=)[0-9a-f]+/gi, "$1***");

/** Append one line to the log. Never throws: a full disk must not take the app down with it. */
function write(level: string, args: unknown[]) {
	if (!logFile) return;
	try {
		if ((statSync(logFile, { throwIfNoEntry: false })?.size ?? 0) > MAX_BYTES) renameSync(logFile, `${logFile}.1`);
		appendFileSync(logFile, `${new Date().toISOString()} ${level} ${redact(formatWithOptions({ colors: false }, ...args))}\n`);
	} catch {
		// Nowhere left to report it.
	}
}

/** Start copying the console to `dir`/green.log (default ~/.green/logs) and recording crashes. `startup` is the first line. */
export function initLog(startup: string, dir = join(GREEN_HOME, "logs")) {
	try {
		mkdirSync(dir, { recursive: true });
	} catch {
		return; // no log, but the app still runs
	}
	logFile = join(dir, "green.log");
	for (const [method, level] of [["log", "INFO"], ["info", "INFO"], ["warn", "WARN"], ["error", "ERROR"]] as const) {
		const original = console[method].bind(console);
		console[method] = (...args: unknown[]) => {
			original(...args);
			write(level, args);
		};
	}
	// Record without changing what happens next: Bun still prints the error and exits.
	let rethrown: unknown;
	process.on("uncaughtExceptionMonitor", (error) => {
		if (error !== rethrown) write("FATAL", ["uncaught exception:", error]);
	});
	process.on("unhandledRejection", (reason) => {
		write("FATAL", ["unhandled rejection:", reason]);
		rethrown = reason;
		throw reason; // as if there were no handler
	});
	write("INFO", [startup]);
}
