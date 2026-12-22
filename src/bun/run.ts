// Run an external command (git, gh, ps, lsof) and collect its standard output.
// Failures are reported, never thrown: these tools are optional.

export interface RunResult {
	ok: boolean;
	/** Exit code; -1 when the command could not be started (not installed), 124 when it timed out. */
	code: number;
	stdout: string;
	/** The output was longer than `maxBytes`: the command was stopped and `stdout` is its first `maxBytes` bytes. */
	truncated?: boolean;
}

export const NOT_FOUND = -1;
export const TIMED_OUT = 124;

const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * The first `maxBytes` bytes of a stream as text, and whether there was more. `onFull` is called
 * as soon as there is (to stop whatever writes it): the rest is never read into memory.
 */
export async function readUpTo(stream: ReadableStream<Uint8Array>, maxBytes: number, onFull: () => void): Promise<{ text: string; truncated: boolean }> {
	const chunks: Uint8Array[] = [];
	let size = 0;
	let truncated = false;
	const reader = stream.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (size + value.length > maxBytes) {
			// Cut at the same byte every time, wherever the chunks happen to end: callers compare one answer with the next.
			chunks.push(value.subarray(0, maxBytes - size));
			truncated = true;
			onFull();
			void reader.cancel().catch(() => {});
			break;
		}
		chunks.push(value);
		size += value.length;
	}
	return { text: new TextDecoder().decode(Buffer.concat(chunks)), truncated };
}

export async function runCommand(
	command: string[],
	options: {
		cwd?: string;
		/** Added to this process's environment, or (with `replaceEnv`) used instead of it. */
		env?: Record<string, string | undefined>;
		replaceEnv?: boolean;
		timeoutMs?: number;
		/** Keep at most this much output, and stop the command once it has printed more (see RunResult.truncated). */
		maxBytes?: number;
	} = {},
): Promise<RunResult> {
	let proc: Bun.Subprocess<"ignore", "pipe", "ignore">;
	try {
		proc = Bun.spawn(command, {
			cwd: options.cwd,
			stdout: "pipe",
			stderr: "ignore",
			stdin: "ignore",
			// Pass process.env explicitly so Bun picks up runtime PATH additions
			// made by extendPath() (omitting env falls back to the initial C environ).
			env: options.env ? (options.replaceEnv ? options.env : { ...process.env, ...options.env }) : { ...process.env },
		});
	} catch {
		return { ok: false, code: NOT_FOUND, stdout: "" };
	}
	// A hung command (network down, unresponsive network drive) must not hold
	// its caller forever. The output is not awaited past the deadline either:
	// a grandchild may keep the pipe open after the command itself is killed.
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expired = new Promise<null>((resolve) => {
		timer = setTimeout(() => {
			proc.kill();
			resolve(null);
		}, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
	});
	try {
		const output = options.maxBytes === undefined ? new Response(proc.stdout).text().then((text) => ({ text, truncated: false })) : readUpTo(proc.stdout, options.maxBytes, () => proc.kill());
		const finished = await Promise.race([Promise.all([output, proc.exited]), expired]);
		if (!finished) return { ok: false, code: TIMED_OUT, stdout: "" };
		const [{ text, truncated }, code] = finished;
		return truncated ? { ok: false, code, stdout: text, truncated } : { ok: code === 0, code, stdout: text };
	} catch {
		return { ok: false, code: 1, stdout: "" }; // the output could not be read
	} finally {
		clearTimeout(timer);
	}
}
