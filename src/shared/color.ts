// "#rrggbb" colours, as the configuration and the themes write them.

export const isHexColor = (value: string) => /^#[0-9a-f]{6}$/i.test(value);

/** Red, green and blue (0..255) of a "#rrggbb" colour. */
export const hexChannels = (hex: string) => [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)) as [number, number, number];

/** Relative luminance (0 black .. 1 white) of a "#rrggbb" colour; 1 if it is not one. */
export function luminance(color: string): number {
	const hex = /^#?([0-9a-f]{6})$/i.exec(color.trim())?.[1];
	if (!hex) return 1;
	const [r, g, b] = hexChannels(`#${hex}`).map((value) => {
		const channel = value / 255;
		return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
	}) as [number, number, number];
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio (1..21) between two "#rrggbb" colours. */
export function contrast(a: string, b: string): number {
	const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
	return (light + 0.05) / (dark + 0.05);
}
