// What changed between two versions of a file, whole lines at a time, for the
// editor to take over a file rewritten on disk as edits in place.

export interface LineChange {
	from: number;
	to: number;
	insert: string;
}

/** The lines of a text, each with its line break: joined, they are the text again. */
const linesOf = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

/** Of [line before, line after] pairs in the order of the first, the most that are in order in both. */
function inOrder(pairs: [number, number][]): [number, number][] {
	/** ends[n]: the pair that ends the best run of n + 1 pairs, the one with the smallest second number. */
	const ends: number[] = [];
	const previous: number[] = [];
	for (const [index, [, after]] of pairs.entries()) {
		let low = 0;
		let high = ends.length;
		while (low < high) {
			const middle = (low + high) >> 1;
			if (pairs[ends[middle]!]![1] < after) low = middle + 1;
			else high = middle;
		}
		previous[index] = low > 0 ? ends[low - 1]! : -1;
		ends[low] = index;
	}
	const run: [number, number][] = [];
	for (let at = ends.at(-1) ?? -1; at >= 0; at = previous[at]!) run.push(pairs[at]!);
	return run.reverse();
}

/**
 * The changes, in order, that turn `before` into `after`. Lines that appear
 * once in both are matched first (a patience diff), then what is between them
 * in the same way; what has no such line is replaced whole.
 */
export function lineChanges(before: string, after: string): LineChange[] {
	const old = linesOf(before);
	const next = linesOf(after);
	const starts = [0];
	for (const line of old) starts.push(starts.at(-1)! + line.length);
	const changes: LineChange[] = [];

	const compare = (oldFrom: number, oldTo: number, nextFrom: number, nextTo: number) => {
		while (oldFrom < oldTo && nextFrom < nextTo && old[oldFrom] === next[nextFrom]) {
			oldFrom++;
			nextFrom++;
		}
		while (oldFrom < oldTo && nextFrom < nextTo && old[oldTo - 1] === next[nextTo - 1]) {
			oldTo--;
			nextTo--;
		}
		if (oldFrom === oldTo && nextFrom === nextTo) return;
		/** Where each line is on both sides; -1: more than once there. */
		const places = new Map<string, [number, number]>();
		if (oldFrom < oldTo && nextFrom < nextTo) {
			for (let at = oldFrom; at < oldTo; at++) places.set(old[at]!, [places.has(old[at]!) ? -1 : at, -2]);
			for (let at = nextFrom; at < nextTo; at++) {
				const place = places.get(next[at]!);
				if (place) place[1] = place[1] === -2 ? at : -1;
			}
		}
		// In the order of `old`: a Map keeps the order its keys were first added in.
		const same = inOrder([...places.values()].filter(([inOld, inNext]) => inOld >= 0 && inNext >= 0));
		if (same.length === 0) {
			changes.push({ from: starts[oldFrom]!, to: starts[oldTo]!, insert: next.slice(nextFrom, nextTo).join("") });
			return;
		}
		for (const [inOld, inNext] of same) {
			compare(oldFrom, inOld, nextFrom, inNext);
			oldFrom = inOld + 1;
			nextFrom = inNext + 1;
		}
		compare(oldFrom, oldTo, nextFrom, nextTo);
	};
	compare(0, old.length, 0, next.length);
	return changes;
}
