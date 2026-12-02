// Keys that ghostty-web 0.4.0 sends wrong, or not at all, turned into what a
// terminal program expects (what Ghostty and xterm send). Everything else is
// left to ghostty-web, which already encodes Ctrl+letter, Alt/Ctrl+arrows and
// the like correctly.

export interface KeyOptions {
	isMac: boolean;
	/**
	 * Windows: PSReadLine takes the ESC of Shift+Enter as "revert line", and
	 * whether ConPTY passes CSI u on is not known: neither is sent there.
	 */
	isWindows: boolean;
	/** macOS: Option+key sends ESC and the key, as Alt does (Ghostty's macos-option-as-alt). */
	optionAsAlt: boolean;
}

const ESC = "\x1b";
const CSI = "\x1b[";

/** xterm's modified keys: CSI 1;m H for Home, CSI n;m ~ for Delete and F5 up. */
const SPECIAL: Record<string, [number, string]> = {
	Home: [1, "H"],
	End: [1, "F"],
	Delete: [3, "~"],
	F1: [1, "P"],
	F2: [1, "Q"],
	F3: [1, "R"],
	F4: [1, "S"],
	F5: [15, "~"],
	F6: [17, "~"],
	F7: [18, "~"],
	F8: [19, "~"],
	F9: [20, "~"],
	F10: [21, "~"],
	F11: [23, "~"],
	F12: [24, "~"],
};

/**
 * Keys Option-as-Alt turns into ESC + the key. Only those whose character is
 * the same on US and Japanese (JIS) keyboards: Option+¥ still types a
 * backslash on a JIS keyboard.
 */
const ALT_CHARACTERS: Record<string, string> = { Comma: ",", Period: ".", Slash: "/", Minus: "-", Space: " " };

/**
 * The letter of a key, upper case: the one the layout gives (event.key) when
 * that is a plain letter, else the US letter of the physical key (Option
 * turns event.key into another character on macOS).
 */
function letter(event: KeyboardEvent): string | null {
	if (/^[a-z]$/i.test(event.key)) return event.key.toUpperCase();
	return /^Key([A-Z])$/.exec(event.code)?.[1] ?? null;
}

/**
 * What to send for a key, or null to leave it to ghostty-web. Keys that
 * belong to the IME (being composed) are always left alone.
 */
export function terminalKey(event: KeyboardEvent, options: KeyOptions): string | null {
	const { shiftKey: shift, ctrlKey: ctrl, altKey: alt, metaKey: meta, code } = event;
	// A key that belongs to the IME (Shift+Enter or Shift+Tab while converting):
	// its `code` still reads Enter or Tab, so leave it alone here.
	if (event.isComposing || event.keyCode === 229) return null;
	if (meta) return null; // Cmd: verTerm's shortcuts and the menu (see terminal-input.ts)

	if (shift && !ctrl && !alt) {
		if (code === "Enter" || code === "NumpadEnter") return options.isWindows ? null : `${ESC}\r`;
		// ghostty-web sends a bare Tab, and Home, End and F-keys without the Shift.
		if (code === "Tab") return `${CSI}Z`;
		const special = SPECIAL[code];
		if (special) return `${CSI}${special[0]};2${special[1]}`;
		return null;
	}

	const upper = letter(event);
	// Ctrl+Shift+letter: ghostty-web sends plain Ctrl+letter. CSI u (fixterms,
	// as Ghostty sends it) keeps the two apart. Not Ctrl+Shift+C/V outside
	// macOS: there Ctrl+Shift stands for Cmd, and those two copy and paste.
	// Not on Windows (see KeyOptions).
	if (ctrl && shift && !alt && upper && !options.isWindows && (options.isMac || (upper !== "C" && upper !== "V"))) {
		return `${CSI}${upper.toLowerCase().charCodeAt(0)};6u`;
	}

	if (!options.isMac || !alt) return null;
	// Ctrl+Option+letter: ESC and the control character, as Ctrl+Alt+letter elsewhere.
	if (ctrl) return upper ? ESC + String.fromCharCode(upper.charCodeAt(0) - 64) : null;
	if (options.optionAsAlt) {
		if (upper) return ESC + (shift ? upper : upper.toLowerCase());
		const digit = /^Digit([0-9])$/.exec(code)?.[1];
		const character = digit ?? ALT_CHARACTERS[code];
		if (character && !shift) return ESC + character;
		// Any other key types its Option character, as with the setting off.
	}
	// Option types the character macOS gives it (å, ¥, ...). ghostty-web
	// cancelled the key and sent nothing. A dead key (Option+E) is left alone.
	return [...event.key].length === 1 ? event.key : null;
}
