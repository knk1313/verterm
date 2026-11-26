// Text size for terminals, editors and Markdown previews (Cmd +/-/0).
// One setting for the whole window, remembered between launches.

const KEY = "verterm.zoom";
const MIN = 0.6;
const MAX = 2.5;
const listeners = new Set<(scale: number) => void>();

function read(): number {
	try {
		const stored = Number(localStorage.getItem(KEY));
		return Number.isFinite(stored) && stored >= MIN && stored <= MAX ? stored : 1;
	} catch {
		return 1; // storage unavailable
	}
}

let scale = read();

function apply() {
	document.documentElement.style.setProperty("--zoom", String(scale));
	for (const listener of listeners) listener(scale);
	try {
		localStorage.setItem(KEY, String(scale));
	} catch {
		// not remembered, still applied
	}
}

export const textScale = () => scale;

/** direction: 1 larger, -1 smaller, 0 back to the configured size. */
export function zoomText(direction: 1 | -1 | 0) {
	const next = direction === 0 ? 1 : Math.round((scale + direction * 0.1) * 10) / 10;
	scale = Math.min(MAX, Math.max(MIN, next));
	apply();
}

/** Be told when the scale changes (terminals need to re-measure their grid). */
export function onTextScale(listener: (scale: number) => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

document.documentElement.style.setProperty("--zoom", String(scale));
