// Drawing of terminal glyphs shared by ghostty-web's renderer and the IME
// composition, so text looks the same before and after it is committed.
import type { Terminal } from "ghostty-web";

/** The x at which to draw `text` so it sits centred in a span of `span` px (wide glyphs only). */
export function glyphX(ctx: CanvasRenderingContext2D, text: string, x: number, span: number): number {
	if (!span) return x;
	const width = ctx.measureText(text).width;
	return width < span ? x + (span - width) / 2 : x;
}

interface PatchableRenderer {
	ctx?: CanvasRenderingContext2D;
	metrics?: { width: number; height: number; baseline: number };
	renderCellText?: (cell: { width: number }, x: number, y: number) => void;
	glyphsCentred?: boolean;
}

/**
 * ghostty-web draws a wide character (CJK, kana, full-width forms) at the left
 * of its two cells, so the space it does not fill all falls on its right and
 * Japanese text looks unevenly spaced. Centre it in its two cells instead, as
 * native terminals do. Returns false (and changes nothing) if the renderer's
 * private fields are not where we expect them.
 */
export function centreWideGlyphs(term: Terminal): boolean {
	const renderer = term.renderer as unknown as PatchableRenderer | undefined;
	if (!renderer?.ctx || !renderer.metrics || typeof renderer.renderCellText !== "function") return false;
	if (renderer.glyphsCentred) return true;
	const ctx = renderer.ctx;
	const original = renderer.renderCellText.bind(renderer);
	const fill = ctx.fillText.bind(ctx);
	let span = 0;
	ctx.fillText = (text: string, x: number, y: number, maxWidth?: number) =>
		maxWidth === undefined ? fill(text, glyphX(ctx, text, x, span), y) : fill(text, glyphX(ctx, text, x, span), y, maxWidth);
	renderer.renderCellText = (cell, x, y) => {
		span = cell.width === 2 ? (renderer.metrics?.width ?? 0) * 2 : 0;
		try {
			original(cell, x, y);
		} finally {
			span = 0;
		}
	};
	renderer.glyphsCentred = true;
	return true;
}

/** ghostty-web's font metrics: cell size and the text baseline within a cell. */
export function rendererMetrics(term: Terminal): { width: number; height: number; baseline: number } {
	const metrics = (term.renderer as unknown as PatchableRenderer | undefined)?.metrics;
	const width = term.renderer?.charWidth ?? metrics?.width ?? 8;
	const height = term.renderer?.charHeight ?? metrics?.height ?? 16;
	return { width, height, baseline: metrics?.baseline ?? Math.round(height * 0.8) };
}
