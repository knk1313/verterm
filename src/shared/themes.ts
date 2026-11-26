// Built-in colour themes, chosen in the settings like Ghostty's `theme = ...`.
// A theme is the terminal's colours (background, text, 16 ANSI colours) plus
// an accent; the app's own surfaces are derived from the background and text.
// All are dark: the UI's hard-coded overlays assume a dark background.

import { contrast, hexChannels } from "./color";

export interface ThemeColors {
	/** Id of the preset these colours came from, or "custom" once edited by hand. */
	preset: string;
	accent: string;
	accentSoft: string;
	background: string;
	surface: string;
	surfaceRaised: string;
	border: string;
	text: string;
	textMuted: string;
	/** The 16 ANSI colours: black, red, green, yellow, blue, magenta, cyan, white, then the bright ones. */
	ansi: string[];
}

export interface ThemePreset {
	id: string;
	name: string;
	colors: ThemeColors;
}

/** `amount` (0..1) of the way from colour `a` to colour `b`. */
function mix(a: string, b: string, amount: number): string {
	const [from, to] = [hexChannels(a), hexChannels(b)];
	return `#${from.map((value, index) => Math.round(value + (to[index]! - value) * amount).toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Dimmed text: `text` faded towards the background, but never so far that it
 * reads below 4.5:1 (WCAG AA) on the raised surface, the lightest place it sits.
 */
function mutedText(text: string, background: string, raised: string): string {
	let amount = 0.42;
	while (amount > 0 && contrast(mix(text, background, amount), raised) < 4.5) amount -= 0.02;
	return mix(text, background, Math.max(0, amount));
}

function preset(id: string, name: string, background: string, text: string, accent: string, ansi: string): ThemePreset {
	const surfaceRaised = mix(background, text, 0.08);
	return {
		id,
		name,
		colors: {
			preset: id,
			accent,
			accentSoft: mix(accent, background, 0.25),
			background,
			surface: mix(background, "#000000", 0.12),
			surfaceRaised,
			border: mix(background, text, 0.13),
			text,
			textMuted: mutedText(text, background, surfaceRaised),
			ansi: ansi.split(" "),
		},
	};
}

/** Green's own look: neutral greys, and green only where it means something. */
const green: ThemePreset = {
	id: "green",
	name: "Green",
	colors: {
		preset: "green",
		accent: "#39FF14",
		accentSoft: "#2FD411",
		background: "#1e1e1e",
		surface: "#1b1b1b",
		surfaceRaised: "#2a2a2a",
		border: "#2e2e2e",
		text: "#d4d4d4",
		textMuted: "#929292",
		ansi: "#2a2a2a #ff6b6b #2FD411 #e6c452 #5aa9e6 #c58af9 #4dd0c8 #cccccc #6b6b6b #ff8a8a #39FF14 #ffd866 #7cc0ff #d9a9ff #6fe7df #f5f5f5".split(" "),
	},
};

export const THEMES: ThemePreset[] = [
	green,
	preset("mono", "Mono", "#1c1c1c", "#d0d0d0", "#e6e6e6", "#2a2a2a #b0b0b0 #c8c8c8 #d8d8d8 #a0a0a0 #b8b8b8 #c0c0c0 #cccccc #6b6b6b #c4c4c4 #dcdcdc #ececec #b4b4b4 #cccccc #d4d4d4 #f5f5f5"),
	preset("dracula", "Dracula", "#282a36", "#f8f8f2", "#bd93f9", "#21222c #ff5555 #50fa7b #f1fa8c #bd93f9 #ff79c6 #8be9fd #f8f8f2 #6272a4 #ff6e6e #69ff94 #ffffa5 #d6acff #ff92df #a4ffff #ffffff"),
	preset("nord", "Nord", "#2e3440", "#d8dee9", "#88c0d0", "#3b4252 #bf616a #a3be8c #ebcb8b #81a1c1 #b48ead #88c0d0 #e5e9f0 #4c566a #bf616a #a3be8c #ebcb8b #81a1c1 #b48ead #8fbcbb #eceff4"),
	preset("tokyo-night", "Tokyo Night", "#1a1b26", "#c0caf5", "#7aa2f7", "#15161e #f7768e #9ece6a #e0af68 #7aa2f7 #bb9af7 #7dcfff #a9b1d6 #414868 #f7768e #9ece6a #e0af68 #7aa2f7 #bb9af7 #7dcfff #c0caf5"),
	preset("catppuccin-mocha", "Catppuccin Mocha", "#1e1e2e", "#cdd6f4", "#cba6f7", "#45475a #f38ba8 #a6e3a1 #f9e2af #89b4fa #f5c2e7 #94e2d5 #bac2de #585b70 #f38ba8 #a6e3a1 #f9e2af #89b4fa #f5c2e7 #94e2d5 #a6adc8"),
	preset("gruvbox-dark", "Gruvbox Dark", "#282828", "#ebdbb2", "#fabd2f", "#282828 #cc241d #98971a #d79921 #458588 #b16286 #689d6a #a89984 #928374 #fb4934 #b8bb26 #fabd2f #83a598 #d3869b #8ec07c #ebdbb2"),
	preset("one-dark", "One Dark", "#282c34", "#abb2bf", "#61afef", "#282c34 #e06c75 #98c379 #e5c07b #61afef #c678dd #56b6c2 #abb2bf #5c6370 #e06c75 #98c379 #e5c07b #61afef #c678dd #56b6c2 #ffffff"),
	preset("solarized-dark", "Solarized Dark", "#002b36", "#93a1a1", "#268bd2", "#073642 #dc322f #859900 #b58900 #268bd2 #d33682 #2aa198 #eee8d5 #586e75 #cb4b16 #586e75 #657b83 #839496 #6c71c4 #93a1a1 #fdf6e3"),
	preset("monokai", "Monokai", "#272822", "#f8f8f2", "#a6e22e", "#272822 #f92672 #a6e22e #f4bf75 #66d9ef #ae81ff #a1efe4 #f8f8f2 #75715e #f92672 #a6e22e #f4bf75 #66d9ef #ae81ff #a1efe4 #f9f8f5"),
	preset("github-dark", "GitHub Dark", "#0d1117", "#c9d1d9", "#58a6ff", "#484f58 #ff7b72 #3fb950 #d29922 #58a6ff #bc8cff #39c5cf #b1bac4 #6e7681 #ffa198 #56d364 #e3b341 #79c0ff #d2a8ff #56d4dd #f0f6fc"),
];
