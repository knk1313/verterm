// "#rrggbb" colours, as the configuration and the themes write them.

export const isHexColor = (value: string) => /^#[0-9a-f]{6}$/i.test(value);

/** Red, green and blue (0..255) of a "#rrggbb" colour. */
export const hexChannels = (hex: string) => [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)) as [number, number, number];
