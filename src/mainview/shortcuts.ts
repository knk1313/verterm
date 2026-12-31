// Keyboard shortcut matching. Chords come from config.keys ("cmd+shift+d").

import { closeOverlays, overlayIsOpen } from "./overlay";
import type { KeyAction } from "../shared/config";

interface Chord {
	meta: boolean;
	ctrl: boolean;
	alt: boolean;
	shift: boolean;
	/** KeyboardEvent.code for layout-independent keys (letters, digits, arrows). */
	code: string | null;
	/** KeyboardEvent.key values for symbols, whose physical position varies (JIS vs ANSI). */
	keys: string[];
}

const NAMED: Record<string, string> = {
	tab: "Tab",
	enter: "Enter",
	left: "ArrowLeft",
	right: "ArrowRight",
	up: "ArrowUp",
	down: "ArrowDown",
};
const SYMBOLS: Record<string, string[]> = {
	"[": ["[", "{"],
	"]": ["]", "}"],
	"\\": ["\\", "|"],
	"`": ["`", "~"],
	"=": ["=", "+", ";"], // ";" is where "+" lives on JIS keyboards
	"-": ["-", "_"],
	",": [",", "<"],
	".": [".", ">"],
	"/": ["/", "?"],
};

function parse(chord: string, isMac: boolean): Chord | null {
	const parts = chord.toLowerCase().split("+").map((part) => part.trim());
	const key = parts.pop();
	if (!key) return null;
	const has = (name: string) => parts.includes(name);
	let meta = has("cmd");
	let ctrl = has("ctrl");
	let alt = has("alt");
	let shift = has("shift");
	if (!isMac && meta) {
		// No Cmd key: Cmd -> Ctrl+Shift, and the chord's own Shift -> Alt.
		// (Ctrl+Cmd+X therefore collapses to Ctrl+Shift+X.)
		alt = alt || shift;
		meta = false;
		ctrl = true;
		shift = true;
	}
	const symbol = SYMBOLS[key];
	const code = symbol
		? null
		: (NAMED[key] ?? (/^[a-z]$/.test(key) ? `Key${key.toUpperCase()}` : /^[0-9]$/.test(key) ? `Digit${key}` : null));
	if (!symbol && !code) return null;
	return { meta, ctrl, alt, shift, code, keys: symbol ?? [] };
}

function matches(chord: Chord, event: KeyboardEvent): boolean {
	if (event.metaKey !== chord.meta || event.ctrlKey !== chord.ctrl) return false;
	if (event.altKey !== chord.alt || event.shiftKey !== chord.shift) return false;
	return chord.code ? event.code === chord.code : chord.keys.includes(event.key);
}

function createKeymap(
	bindings: Record<KeyAction, string[]>,
	isMac: boolean,
): (event: KeyboardEvent) => KeyAction | null {
	const table: [KeyAction, Chord][] = [];
	for (const [action, chords] of Object.entries(bindings) as [KeyAction, string[]][]) {
		for (const text of chords) {
			const chord = parse(text, isMac);
			if (chord) table.push([action, chord]);
			else console.warn(`[verterm] ignoring unknown shortcut "${text}" for ${action}`);
		}
	}
	return (event) => table.find(([, chord]) => matches(chord, event))?.[0] ?? null;
}

const KEY_LABELS: Record<string, string> = {
	left: "←",
	right: "→",
	up: "↑",
	down: "↓",
	enter: "Enter",
	tab: "Tab",
};

/** Human-readable form of a configured chord for this platform ("⌘⇧D", "Ctrl+Shift+Alt+D"). */
export function formatChord(chord: string, isMac: boolean): string {
	const parts = chord.toLowerCase().split("+").map((part) => part.trim());
	const key = parts.pop() ?? "";
	const label = KEY_LABELS[key] ?? key.toUpperCase();
	const has = (name: string) => parts.includes(name);
	if (isMac) {
		return `${has("ctrl") ? "⌃" : ""}${has("alt") ? "⌥" : ""}${has("shift") ? "⇧" : ""}${has("cmd") ? "⌘" : ""}${label}`;
	}
	// Same translation as parse(): Cmd -> Ctrl+Shift, the chord's own Shift -> Alt.
	const ctrl = has("ctrl") || has("cmd");
	const shift = has("cmd") || (has("shift") && !has("cmd"));
	const alt = has("alt") || (has("cmd") && has("shift"));
	return [ctrl && "Ctrl", shift && "Shift", alt && "Alt", label].filter(Boolean).join("+");
}

/**
 * Number-row jumps, with the modifiers of the keys that open and close each (9 = last): Shift+Cmd+1..8
 * selects a workspace, Ctrl+Cmd+1..8 a group of the workspace in front (a row of the sidebar) and Cmd+1..8
 * a tab in the focused pane (Ctrl+1..8 too, as before). Shift+Cmd+3/4/5 are macOS's screenshots unless the user moved those.
 * Windows/Linux (Cmd read as Ctrl+Shift, its Shift as Alt): Ctrl+Shift+Alt+digit for workspaces,
 * Ctrl+Shift+digit for groups, Alt+digit for tabs (Cmd+digit would be Ctrl+Shift+digit, the groups').
 */
function digitJump(event: KeyboardEvent, isMac: boolean): { target: "workspace" | "group" | "tab"; index: number } | null {
	const digit = /^Digit([1-9])$/.exec(event.code)?.[1];
	if (!digit) return null;
	const index = digit === "9" ? Number.MAX_SAFE_INTEGER : Number(digit) - 1;
	const only = (meta: boolean, ctrl: boolean, alt: boolean, shift: boolean) =>
		event.metaKey === meta && event.ctrlKey === ctrl && event.altKey === alt && event.shiftKey === shift;
	if (isMac) {
		if (only(true, false, false, true)) return { target: "workspace", index };
		if (only(true, true, false, false)) return { target: "group", index };
		if (only(true, false, false, false) || only(false, true, false, false)) return { target: "tab", index };
	} else {
		if (only(false, true, true, true)) return { target: "workspace", index };
		if (only(false, true, false, true)) return { target: "group", index };
		if (only(false, false, true, false)) return { target: "tab", index };
	}
	return null;
}

/**
 * The shortcuts that do nothing while something is laid over the panes (quick
 * open, the command palette, the settings, the notification list, a menu):
 * the ones that close or wipe what is behind it, which the person is not
 * looking at. Cmd+W typed into quick open closed the tab behind it.
 */
const NOT_UNDER_AN_OVERLAY: ReadonlySet<KeyAction> = new Set<KeyAction>(["closeTab", "closeGroup", "closeWorkspace", "clearTerminal"]);

/** These close or lie over the overlay themselves, or change nothing behind it. */
const KEEPS_OVERLAY: ReadonlySet<KeyAction> = new Set<KeyAction>(["toggleSidebar", "zoomIn", "zoomOut", "zoomReset", "quickOpen", "commandPalette", "jumpAnywhere", "toggleNotifications", "openSettings", "newTask", "cleanWorktrees"]);

let suspended = false;
let rebuild = () => {};

/** Stop handling shortcuts for a while (the settings are recording a key). */
export function suspendShortcuts(value: boolean) {
	suspended = value;
}

/** Re-read the bindings after they were edited in place. */
export function refreshShortcuts() {
	rebuild();
}

const CODE_KEYS: Record<string, string> = {
	BracketLeft: "[",
	BracketRight: "]",
	Backslash: "\\",
	Backquote: "`",
	Equal: "=",
	Minus: "-",
	Comma: ",",
	Period: ".",
	Slash: "/",
	Tab: "tab",
	Enter: "enter",
	ArrowLeft: "left",
	ArrowRight: "right",
	ArrowUp: "up",
	ArrowDown: "down",
};

/**
 * The configured form ("cmd+shift+d") of a pressed key combination, or null
 * for a bare modifier or a key that cannot be bound. The inverse of parse().
 */
export function chordFromEvent(event: KeyboardEvent, isMac: boolean): string | null {
	const key = /^Key([A-Z])$/.exec(event.code)?.[1]?.toLowerCase() ?? /^Digit([0-9])$/.exec(event.code)?.[1] ?? CODE_KEYS[event.code];
	if (!key) return null;
	let cmd = event.metaKey;
	let { ctrlKey: ctrl, altKey: alt, shiftKey: shift } = event;
	if (!isMac && ctrl && shift) {
		// Ctrl+Shift is this platform's Cmd, and Alt on top of it the chord's Shift.
		cmd = true;
		ctrl = false;
		shift = alt;
		alt = false;
	}
	if (!cmd && !ctrl && !alt) return null; // would swallow plain typing
	// The order the defaults are written in (verterm.config.ts), so recording a default again gives the default.
	return [ctrl && "ctrl", alt && "alt", cmd && "cmd", shift && "shift", key].filter(Boolean).join("+");
}

/** Whether two configured chords are the same keys, in whichever order their modifiers are written ("shift+cmd+d", "cmd+shift+d"). */
export function sameChord(a: string, b: string): boolean {
	const canonical = (chord: string) => {
		const parts = chord.toLowerCase().split("+").map((part) => part.trim());
		const key = parts.pop() ?? "";
		return [...parts.sort(), key].join("+");
	};
	return canonical(a) === canonical(b);
}

export interface ShortcutHandlers {
	run(action: KeyAction): void;
	selectWorkspace(index: number): void;
	selectGroup(index: number): void;
	selectTab(index: number): void;
}

/**
 * Windows/Linux: Ctrl+Shift+arrow extends the selection in a text field (by word, by line), and it is
 * also what the group and workspace switches translate to there. In a field (the editor, a search
 * box, a name being typed) the key is the field's; everywhere else, the terminal included, it is the shortcut.
 */
function selectsText(event: KeyboardEvent, isMac: boolean): boolean {
	if (isMac || !event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey || !event.code.startsWith("Arrow")) return false;
	const target = event.target;
	if (!(target instanceof HTMLElement) || target.closest(".terminal-host")) return false;
	return target.isContentEditable || target.matches("input, textarea");
}

/** Listen in the capture phase so shortcuts win over the focused terminal. */
export function bindShortcuts(bindings: Record<KeyAction, string[]>, isMac: boolean, handlers: ShortcutHandlers) {
	let keymap = createKeymap(bindings, isMac);
	rebuild = () => {
		keymap = createKeymap(bindings, isMac);
	};
	window.addEventListener(
		"keydown",
		(event) => {
			if (suspended || selectsText(event, isMac)) return;
			const action = keymap(event);
			const jump = action ? null : digitJump(event, isMac);
			if (!action && !jump) return;
			event.preventDefault();
			event.stopPropagation();
			// Taken (so the key does nothing else either), but not acted on.
			if (action && overlayIsOpen() && NOT_UNDER_AN_OVERLAY.has(action)) return;
			if (overlayIsOpen() && !(action && KEEPS_OVERLAY.has(action))) closeOverlays();
			if (action) handlers.run(action);
			else if (jump?.target === "workspace") handlers.selectWorkspace(jump.index);
			else if (jump?.target === "group") handlers.selectGroup(jump.index);
			else if (jump) handlers.selectTab(jump.index);
		},
		true,
	);
}
