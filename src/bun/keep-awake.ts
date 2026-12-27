// "Keep awake": hold the machine out of idle sleep while the status bar's
// switch is on, with a program of the system's own. Never remembered between
// launches.
//
// CROSS-PLATFORM NOTE: macOS (caffeinate) and Linux with systemd-inhibit only.
// Elsewhere it is unsupported and the status bar shows no button.

import type { KeepAwake } from "../shared/config";

/** How long a program that cannot work (no systemd running) is given to give up. */
const SETTLE_MS = 300;

/** `stub`: smoke and demo runs only flip the state, and start nothing. */
export function keepAwake(stub: boolean) {
	const supported =
		process.platform === "darwin" ? stub || !!Bun.which("caffeinate") : process.platform === "linux" ? stub || !!Bun.which("systemd-inhibit") : false;
	let stubbed = false;
	let child: Bun.Subprocess<"pipe", "ignore", "ignore"> | null = null;

	const start = () =>
		Bun.spawn(
			process.platform === "darwin"
				? // -w: gone with this process, however it ends.
					["caffeinate", "-i", "-w", String(process.pid)]
				: // `cat` ends when its input closes: when turned off, and when this process ends however it does.
					["systemd-inhibit", "--what=idle", "--who=verTerm", "--why=Keep awake", "cat"],
			{ stdin: "pipe", stdout: "ignore", stderr: "ignore" },
		);
	const stop = () => {
		if (!child) return;
		void child.stdin.end();
		if (process.platform === "darwin") child.kill();
		child = null;
	};
	process.on("exit", stop);

	const state = (): KeepAwake => ({ supported, on: stub ? stubbed : child !== null && child.exitCode === null });

	return {
		state,
		/** Throws when the program could not be started. */
		async set(on: boolean): Promise<KeepAwake> {
			if (!supported) throw new Error("この環境ではスリープを止められません");
			if (stub) stubbed = on;
			else if (!on) stop();
			else if (!state().on) {
				child = start();
				const started = child;
				await Promise.race([started.exited, Bun.sleep(SETTLE_MS)]);
				if (started.exitCode !== null) {
					if (child === started) child = null;
					throw new Error(`スリープを止めるコマンドが終了しました（終了コード ${started.exitCode}）`);
				}
			}
			return state();
		},
	};
}
