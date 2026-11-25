import { hexChannels } from "../shared/color";
import type { GreenConfig } from "../shared/config";

/** Relative luminance (0 black .. 1 white) of a "#rrggbb" colour. */
function luminance(color: string): number {
	const hex = /^#?([0-9a-f]{6})$/i.exec(color.trim())?.[1];
	if (!hex) return 1;
	const [r, g, b] = hexChannels(`#${hex}`).map((value) => {
		const channel = value / 255;
		return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
	}) as [number, number, number];
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Push the configured colours and fonts into the CSS custom properties. */
export function applyTheme(config: GreenConfig) {
	const { theme } = config;
	const variables: Record<string, string> = {
		"--accent": theme.accent,
		"--accent-soft": theme.accentSoft,
		"--bg": theme.background,
		"--surface": theme.surface,
		"--surface-raised": theme.surfaceRaised,
		"--border": theme.border,
		"--text": theme.text,
		"--text-muted": theme.textMuted,
		"--mono": config.terminal.fontFamily,
		// Text on an accent-coloured surface: whichever of black and white reads better.
		"--on-accent": luminance(theme.accent) > 0.179 ? "#000000" : "#ffffff",
	};
	for (const [name, value] of Object.entries(variables)) {
		document.documentElement.style.setProperty(name, value);
	}
}
