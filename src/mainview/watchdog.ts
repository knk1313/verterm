// Tells the main process, every couple of seconds, that this page still runs
// (src/bun/watchdog.ts). When the page stops answering while it is on screen
// and has the keyboard (a script stuck in a loop: the window freezes), the
// main process notices, says so, and logs what came just before: the last
// keys pressed and where. Only the kind of key is kept, never the text typed:
// a printable character is recorded as "文字", whatever it was.

import type { PageBeat } from "../shared/watchdog";
import { api } from "./api";

const BEAT_MS = 2000;
const KEPT = 12;

/** "Cmd+Shift+P", "Enter", "ArrowDown", "文字", "Shift+文字"; the IME's keys as "IME". */
export function describeKey(event: KeyboardEvent): string {
	if (event.isComposing || event.keyCode === 229) return "IME";
	const modifiers = [event.ctrlKey && "Ctrl", event.altKey && "Option", event.shiftKey && "Shift", event.metaKey && "Cmd"].filter(Boolean) as string[];
	// A character typed is not kept, only that one was (and with which modifiers, which say what it did).
	const typed = [...event.key].length === 1;
	const name = typed ? (event.ctrlKey || event.altKey || event.metaKey ? event.code.replace(/^Key|^Digit/, "") : "文字") : event.key;
	return [...modifiers.filter((mod) => !(typed && mod === "Shift" && name === "文字")), name].join("+");
}

/** Where a key went: the element, by its tag and first class ("TEXTAREA", "INPUT.palette-input"). */
export function describeTarget(target: EventTarget | null): string {
	if (!(target instanceof Element)) return "?";
	const kind = target.classList[0];
	return kind ? `${target.tagName}.${kind}` : target.tagName;
}

/** Start beating; `front` names what is in front (a terminal, a Markdown preview, ...). */
export function startWatchdog(front: () => string) {
	const keys: PageBeat["keys"] = [];
	const record = (key: string, target: string) => {
		keys.push({ at: Date.now(), key, target });
		if (keys.length > KEPT) keys.shift();
	};
	window.addEventListener(
		"keydown",
		(event) => {
			record(describeKey(event), describeTarget(event.target));
		},
		true,
	);
	window.addEventListener(
		"mousedown",
		(event) => {
			const resizer = event.target instanceof Element ? event.target.closest(".resizer") : null;
			if (resizer) record("resize-drag", resizer.id ? `#${resizer.id}` : describeTarget(resizer));
		},
		true,
	);
	window.addEventListener("verterm-resize-end", () => record("resize-end", "window"));
	let lastWindowResize = 0;
	window.addEventListener("resize", () => {
		const now = Date.now();
		if (now - lastWindowResize < 500) return;
		lastWindowResize = now;
		record("window-resize", `${window.innerWidth}x${window.innerHeight}`);
	});
	// Before the first workspace opens there is nothing in front (and asking throws): beat anyway.
	const inFront = () => {
		try {
			return front();
		} catch {
			return "none";
		}
	};
	const beat = () => {
		const page: PageBeat = { at: Date.now(), visible: document.visibilityState === "visible", focused: document.hasFocus(), front: inFront(), keys: keys.slice() };
		api.heartbeat(page).catch(() => {});
	};
	// Hidden, a page's timers are slowed: say so at once, so the silence that follows is not taken for a freeze.
	document.addEventListener("visibilitychange", beat);
	window.addEventListener("blur", beat);
	window.addEventListener("focus", beat);
	setInterval(beat, BEAT_MS);
	beat();
}
