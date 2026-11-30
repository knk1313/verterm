import { onColor, readableOn } from "../shared/color";
import type { VertermConfig } from "../shared/config";

/** Push the configured colours and fonts into the CSS custom properties. */
export function applyTheme(config: VertermConfig) {
	const { theme } = config;
	const variables: Record<string, string> = {
		"--accent": theme.accent,
		"--bg": theme.background,
		"--surface": theme.surface,
		"--surface-raised": theme.surfaceRaised,
		"--border": theme.border,
		"--text": theme.text,
		"--text-muted": theme.textMuted,
		"--mono": config.terminal.fontFamily,
		// Text on an accent-coloured surface: whichever of black and white reads better.
		"--on-accent": onColor(theme.accent),
		// The accent as a text colour: nudged until it reads at 4.5:1 on every surface it sits on.
		"--accent-text": readableOn(theme.accent, [theme.background, theme.surface, theme.surfaceRaised]),
	};
	for (const [name, value] of Object.entries(variables)) {
		document.documentElement.style.setProperty(name, value);
	}
}
