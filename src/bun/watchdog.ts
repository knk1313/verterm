// Notices when the window's page stops answering (src/mainview/watchdog.ts):
// a script stuck in a loop freezes the whole window, while the terminals keep
// running here. The page beats every 2 s; when the last beat said it was on
// screen with the keyboard and nothing came for a while, this logs what came
// just before (the last keys, by kind, and what was in front) and tells the
// user how to get the window back. Restarting is the way: a stuck page does
// not take a reload, and Cmd+Q is handled here, not in the page.

import { Utils } from "electrobun/main";
import type { PageBeat } from "../shared/watchdog";

/** Silence this long from a page that was on screen with the keyboard counts as frozen. */
export const FROZEN_MS = 20_000;
const CHECK_MS = 5000;

/**
 * What to log about a page that stopped: how long it has been silent, what was in front, the keys just before.
 * The keys' times are the page's own, so they are counted from the page's last beat, not from our clock.
 */
export function describeFreeze(beat: PageBeat, silentMs: number): string {
	const keys = beat.keys.map(({ at, key, target }) => `${key}@${target} ${Math.round((beat.at - at) / 1000)}s`).join(", ");
	return `[watchdog] the window's page has not answered for ${Math.round(silentMs / 1000)}s (counted from waking, if the Mac slept); in front: ${beat.front || "?"}; last keys (newest last, seconds before the page's last beat): ${keys || "none"}`;
}

export class Watchdog {
	private last: PageBeat | null = null;
	/** When the last beat arrived here (the page's clock is not ours). */
	private lastAt = 0;
	private frozenSince: number | null = null;
	/** When this last looked: a long gap means the Mac slept, and the page has not had its turn yet. */
	private lastCheck = 0;
	private timer: ReturnType<typeof setInterval> | null = null;

	constructor(private readonly tell: (beat: PageBeat) => void = askToRestart) {}

	beat(beat: PageBeat) {
		if (this.frozenSince !== null) console.warn(`[watchdog] the window's page answers again after ${Math.round((Date.now() - this.frozenSince) / 1000)}s`);
		this.frozenSince = null;
		this.last = beat;
		this.lastAt = Date.now();
	}

	start() {
		this.timer ??= setInterval(() => this.check(Date.now()), CHECK_MS);
	}

	/** Look once. True when it found the page frozen just now. */
	check(now: number): boolean {
		const slept = this.lastCheck !== 0 && now - this.lastCheck > CHECK_MS * 3;
		this.lastCheck = now;
		// Back from sleep: the page's timers resume too; give it a full spell before judging.
		if (slept) this.lastAt = now;
		const beat = this.last;
		// Hidden or in the background, a page's timers are slowed: its silence means nothing.
		if (!beat || !beat.visible || !beat.focused || this.frozenSince !== null || now - this.lastAt < FROZEN_MS) return false;
		this.frozenSince = this.lastAt;
		console.warn(describeFreeze(beat, now - this.lastAt));
		this.tell(beat);
		return true;
	}

	stop() {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
	}
}

async function askToRestart() {
	const { response } = await Utils.showMessageBox({
		type: "warning",
		title: "verTerm",
		message:
			"verTerm の画面が応答していません。\n\n終了して開き直すと戻ります。ターミナルで動いているコマンドも終わります。\n\nしばらく待つと戻ることもあります。直前の操作は ~/.verterm/logs/verterm.log に記録しました。",
		buttons: ["待つ", "終了する"],
		defaultId: 0,
		cancelId: 0,
	});
	// Through the usual quit, so unsaved edits are still asked about (src/bun/quit-guard.ts).
	if (response === 1) Utils.quit();
}
