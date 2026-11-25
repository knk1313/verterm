import type { GreenConfig } from "../shared/config";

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
	};
	for (const [name, value] of Object.entries(variables)) {
		document.documentElement.style.setProperty(name, value);
	}
}
