// Run an external command (git, gh, ps, lsof) and collect its standard output.
// Failures are reported, never thrown: these tools are optional.

export interface RunResult {
	ok: boolean;
	/** Exit code; -1 when the command could not be started (not installed), 124 when it timed out. */
	code: number;
	stdout: string;
}

export const NOT_FOUND = -1;
export const TIMED_OUT = 124;

const DEFAULT_TIMEOUT_MS = 10_000;

export async function runCommand(
	command: string[],
	options: {
		cwd?: string;
		/** Added to this process's environment, or (with `replaceEnv`) used instead of it. */
		env?: Record<string, string | undefined>;
		replaceEnv?: boolean;
		timeoutMs?: number;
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
		const finished = await Promise.race([Promise.all([new Response(proc.stdout).text(), proc.exited]), expired]);
		if (!finished) return { ok: false, code: TIMED_OUT, stdout: "" };
		const [stdout, code] = finished;
		return { ok: code === 0, code, stdout };
	} catch {
		return { ok: false, code: 1, stdout: "" }; // the output could not be read
	} finally {
		clearTimeout(timer);
	}
}
