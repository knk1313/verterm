// Limits how often work that follows a size change runs, without ever
// losing the last change. Both helpers call `fn` with no arguments: it reads
// the current size itself when it runs, so a call that was folded into a
// later one cannot leave a stale value behind.

export interface Limited {
	(): void;
	/** Runs a waiting call now (nothing happens if none is waiting). */
	flush(): void;
	/** Drops a waiting call. */
	cancel(): void;
}

/**
 * At most one run per `ms`, counted from the end of the previous run. The
 * first call runs at once; calls inside the window are folded into one run
 * at its end. Timers, not
 * requestAnimationFrame: frames are not produced while the window is
 * covered, and a refit waiting for one was lost.
 */
export function throttle(fn: () => void, ms: number): Limited {
	let last = -Infinity;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const run = () => {
		timer = undefined;
		try {
			fn();
		} finally {
			// Counted from the end of the run: a slow run (a reflow of a long
			// scrollback) still leaves `ms` free for everything else.
			last = performance.now();
		}
	};
	const call = (() => {
		if (timer !== undefined) return;
		const wait = last + ms - performance.now();
		if (wait <= 0) run();
		else timer = setTimeout(run, wait);
	}) as Limited;
	call.flush = () => {
		if (timer === undefined) return;
		clearTimeout(timer);
		run();
	};
	call.cancel = () => {
		if (timer !== undefined) clearTimeout(timer);
		timer = undefined;
	};
	return call;
}

/** One run, `ms` after the last call: the value once it has settled. */
export function debounce(fn: () => void, ms: number): Limited {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const run = () => {
		timer = undefined;
		fn();
	};
	const call = (() => {
		if (timer !== undefined) clearTimeout(timer);
		timer = setTimeout(run, ms);
	}) as Limited;
	call.flush = () => {
		if (timer === undefined) return;
		clearTimeout(timer);
		run();
	};
	call.cancel = () => {
		if (timer !== undefined) clearTimeout(timer);
		timer = undefined;
	};
	return call;
}
