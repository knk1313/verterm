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

/** Text on a surface of this colour: whichever of black and white reads better (always 4.5:1 or more). */
export function onColor(color: string): string {
	return luminance(color) > 0.179 ? "#000000" : "#ffffff";
}

/** `color` moved towards `target` by `amount` (0..1), as "#rrggbb". */
function mixHex(color: string, target: string, amount: number): string {
	const from = hexChannels(color);
	const to = hexChannels(target);
	return `#${from.map((value, i) => Math.round(value + (to[i]! - value) * amount).toString(16).padStart(2, "0")).join("")}`;
}

/**
 * `color` as text on every one of `backgrounds`: unchanged when it already
 * reads at `min`:1 on each, otherwise moved towards white (dark backgrounds)
 * or black (light ones) just far enough that it does. Not a "#rrggbb" colour:
 * returned as it is.
 */
export function readableOn(color: string, backgrounds: string[], min = 4.5): string {
	if (!isHexColor(color) || !backgrounds.every(isHexColor)) return color;
	const worst = (candidate: string) => Math.min(...backgrounds.map((background) => contrast(candidate, background)));
	const darkest = Math.min(...backgrounds.map(luminance));
	const target = darkest < 0.18 ? "#ffffff" : "#000000";
	for (let step = 0; step <= 20; step++) {
		const candidate = mixHex(color, target, step / 20);
		if (worst(candidate) >= min) return candidate;
	}
	return target;
}
