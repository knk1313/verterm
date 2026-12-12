// Pseudo-terminal backends.
//
//   macOS / Linux : Bun's built-in PTY (Bun.spawn `terminal` option).
//   Windows       : Bun has no built-in PTY there ("Only available on POSIX
//                   systems"), so we use bun-pty (ConPTY through a Rust FFI
//                   library; confirmed working on GitHub's windows-latest
//                   runner). If that library cannot be loaded we fall back to
//                   a plain piped shell so the terminal pane still opens.
//
// CROSS-PLATFORM NOTE: the "pipe" fallback is NOT a real terminal — no cursor
// addressing, no resize, and full-screen programs (vim, claude, htop) will not
// work in it. The smoke report records which backend is active, and the pipe
// fallback prints a warning on the terminal's first line.

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

export type PtyBackend = "bun-terminal" | "bun-pty" | "pipe";

export interface PtyOptions {
	shell: string;
	args: string[];
	cwd: string;
	cols: number;
	rows: number;
	env: Record<string, string>;
}

export interface PtySession {
	backend: PtyBackend;
	/** Process id of the shell, or null if the backend does not expose it. */
	pid: number | null;
	write(data: string): void;
	resize(cols: number, rows: number): void;
	kill(): void;
	/**
	 * Would the interrupt key, typed now, make the terminal throw away the output
	 * it still holds? True in the usual mode of a shell running a command (ISIG
	 * on, NOFLSH off: the kernel flushes on Ctrl+C); false while a program reads
	 * the keys itself (vim, an agent's prompt), and where the mode cannot be read.
	 */
	interruptDiscardsOutput(): boolean;
	onData(cb: (data: Uint8Array) => void): void;
	onExit(cb: (code: number | null) => void): void;
}

const isWindows = process.platform === "win32";

// termios c_lflag bits (<termios.h>): they differ between macOS and Linux.
const ISIG = process.platform === "darwin" ? 0x80 : 0x1;
const NOFLSH = process.platform === "darwin" ? 0x80000000 : 0x80;

export function defaultShell(): { shell: string; args: string[] } {
	if (isWindows) {
		return { shell: "powershell.exe", args: ["-NoLogo"] };
	}
	return { shell: process.env.SHELL || "/bin/zsh", args: ["-l"] };
}

/** Buffers output that arrives before a listener is attached. */
class Emitter<T> {
	private listener: ((value: T) => void) | null = null;
	private pending: T[] = [];
	emit(value: T) {
		if (this.listener) this.listener(value);
		else this.pending.push(value);
	}
	on(cb: (value: T) => void) {
		this.listener = cb;
		for (const value of this.pending.splice(0)) cb(value);
	}
}

function spawnBunTerminal(opts: PtyOptions): PtySession {
	const data = new Emitter<Uint8Array>();
	const exit = new Emitter<number | null>();
	const proc = Bun.spawn([opts.shell, ...opts.args], {
		cwd: opts.cwd,
		env: opts.env,
		terminal: {
			cols: opts.cols,
			rows: opts.rows,
			name: "xterm-256color",
			// Copy: Bun may reuse the underlying buffer after the callback returns.
			data: (_term, chunk) => data.emit(new Uint8Array(chunk)),
		},
	});
	proc.exited.then((code) => exit.emit(code)).catch(() => exit.emit(null));
	return {
		backend: "bun-terminal",
		pid: proc.pid,
		write: (text) => {
			proc.terminal?.write(text);
		},
		resize: (cols, rows) => {
			try {
				proc.terminal?.resize(cols, rows);
			} catch {
				// The process may already be gone.
			}
		},
		kill: () => {
			try {
				proc.kill();
				proc.terminal?.close();
			} catch {
				// already closed
			}
		},
		interruptDiscardsOutput: () => {
			try {
				const flags = proc.terminal?.localFlags;
				// >>> 0: NOFLSH is the top bit on macOS, and the flags may come back signed.
				return typeof flags === "number" && ((flags >>> 0) & ISIG) !== 0 && ((flags >>> 0) & NOFLSH) === 0;
			} catch {
				return false; // closed
			}
		},
		onData: (cb) => data.on(cb),
		onExit: (cb) => exit.on(cb),
	};
}

/** Point bun-pty at the DLL shipped in the app bundle (see electrobun.config.ts). */
function locateWindowsPtyLibrary() {
	if (process.env.BUN_PTY_LIB) return;
	const name = process.arch === "arm64" ? "rust_pty_arm64.dll" : "rust_pty.dll";
	const candidates = [
		// Packaged app: <Resources>/app/bun/index.js -> <Resources>/app/native
		join(dirname(Bun.main), "..", "native", name),
		join(process.cwd(), "..", "Resources", "app", "native", name),
		// Running from the repo (bun src/bun/index.ts)
		join(process.cwd(), "node_modules/bun-pty/rust-pty/target/release", name),
	];
	const found = candidates.find((path) => existsSync(path));
	if (found) process.env.BUN_PTY_LIB = found;
}

async function spawnBunPty(opts: PtyOptions): Promise<PtySession> {
	locateWindowsPtyLibrary();
	const { spawn } = await import("bun-pty");
	const pty = spawn(opts.shell, opts.args, {
		name: "xterm-256color",
		cols: opts.cols,
		rows: opts.rows,
		cwd: opts.cwd,
		env: opts.env,
	});
	const encoder = new TextEncoder();
	const data = new Emitter<Uint8Array>();
	const exit = new Emitter<number | null>();
	pty.onData((chunk: string | Uint8Array) =>
		data.emit(typeof chunk === "string" ? encoder.encode(chunk) : chunk),
	);
	pty.onExit((event: { exitCode: number }) => exit.emit(event.exitCode));
	return {
		backend: "bun-pty",
		pid: typeof pty.pid === "number" ? pty.pid : null,
		write: (text) => pty.write(text),
		resize: (cols, rows) => {
			try {
				pty.resize(cols, rows);
			} catch {
				// ignore
			}
		},
		kill: () => {
			try {
				pty.kill();
			} catch {
				// ignore
			}
		},
		interruptDiscardsOutput: () => false, // ConPTY: the mode is not ours to read
		onData: (cb) => data.on(cb),
		onExit: (cb) => exit.on(cb),
	};
}

/**
 * Last-resort backend: a shell on plain pipes with a tiny line editor so that
 * typing is at least visible. See the CROSS-PLATFORM NOTE at the top.
 */
function spawnPipe(opts: PtyOptions, reason: string): PtySession {
	const encoder = new TextEncoder();
	const data = new Emitter<Uint8Array>();
	const exit = new Emitter<number | null>();
	// Without a console PowerShell only reads commands from a pipe when told to.
	const args =
		/powershell|pwsh/i.test(opts.shell) && !opts.args.some((arg) => /^-(command|c|file)$/i.test(arg))
			? [...opts.args, "-Command", "-"]
			: opts.args;
	const proc = Bun.spawn([opts.shell, ...args], {
		cwd: opts.cwd,
		env: opts.env,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	const say = (text: string) => data.emit(encoder.encode(text));
	say(
		`\x1b[33m[verTerm] PTY unavailable (${reason}). Running "${opts.shell}" on plain pipes: ` +
			`interactive full-screen programs will not work.\x1b[0m\r\n`,
	);
	const pump = async (stream: ReadableStream<Uint8Array>) => {
		const decoder = new TextDecoder();
		const reader = stream.getReader();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			// Pipes give bare \n; the emulator needs \r\n.
			say(decoder.decode(value, { stream: true }).replace(/\r?\n/g, "\r\n"));
		}
	};
	pump(proc.stdout).catch(() => {});
	pump(proc.stderr).catch(() => {});
	proc.exited.then((code) => exit.emit(code)).catch(() => exit.emit(null));

	let line = "";
	return {
		backend: "pipe",
		pid: proc.pid,
		write: (text) => {
			for (const ch of text) {
				if (ch === "\r" || ch === "\n") {
					say("\r\n");
					proc.stdin.write(`${line}\n`);
					proc.stdin.flush();
					line = "";
				} else if (ch === "\x7f" || ch === "\b") {
					if (line.length > 0) {
						line = line.slice(0, -1);
						say("\b \b");
					}
				} else if (ch === "\x03") {
					line = "";
					say("^C\r\n");
				} else if (ch >= " ") {
					line += ch;
					say(ch);
				}
			}
		},
		resize: () => {},
		kill: () => {
			try {
				proc.kill();
			} catch {
				// ignore
			}
		},
		interruptDiscardsOutput: () => false,
		onData: (cb) => data.on(cb),
		onExit: (cb) => exit.on(cb),
	};
}

let windowsBackend: PtyBackend | null = null;

/** Which backend new terminals will use on this machine. */
export function expectedBackend(): PtyBackend {
	if (!isWindows) return "bun-terminal";
	return windowsBackend ?? "bun-pty";
}

export async function spawnPty(opts: PtyOptions): Promise<PtySession> {
	if (!isWindows) return spawnBunTerminal(opts);
	if (windowsBackend !== "pipe") {
		try {
			const session = await spawnBunPty(opts);
			windowsBackend = "bun-pty";
			return session;
		} catch (error) {
			console.error("[verterm] bun-pty failed, falling back to pipes:", error);
			windowsBackend = "pipe";
			return spawnPipe(opts, error instanceof Error ? error.message.split("\n")[0]! : String(error));
		}
	}
	return spawnPipe(opts, "bun-pty could not be loaded");
}
