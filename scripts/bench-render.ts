// How long the renderer spends reading the screen for one frame, with and
// without the one-read patch in src/mainview/terminal-render.ts.
//
//   bun scripts/bench-render.ts [cols] [rows]
//
// ghostty-web's CanvasRenderer needs a canvas, so this calls getLine the way
// its render() does (every row it is about to draw) and leaves the drawing
// out: what is measured is only the reading, which is what the patch changes.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ghostty } from "ghostty-web";
import { paintWithOneRead } from "../src/mainview/terminal-render";

const cols = Number(process.argv[2] ?? 200);
const rows = Number(process.argv[3] ?? 60);
const dist = dirname(fileURLToPath(import.meta.resolve("ghostty-web")));
const module = await WebAssembly.compile(readFileSync(join(dist, "ghostty-vt.wasm")));
const ghostty = new Ghostty(await WebAssembly.instantiate(module, { env: { log: () => {} } }));
const screen = ghostty.createTerminal(cols, rows, { scrollbackLimit: 10_000 * 3600 });
const encode = (text: string) => new TextEncoder().encode(text);

let fill = "";
for (let row = 0; row < rows * 3; row++) fill += `line ${row} ${"x".repeat(Math.max(0, cols - 20))}\r\n`;
screen.write(encode(fill));

/** What CanvasRenderer.render reads: each dirty row and the rows on either side of it. */
const readDirtyRows = () => {
	screen.getCursor();
	const wanted = new Set<number>();
	for (let row = 0; row < rows; row++) {
		if (!screen.isRowDirty(row)) continue;
		wanted.add(row);
		if (row > 0) wanted.add(row - 1);
		if (row < rows - 1) wanted.add(row + 1);
	}
	for (const row of wanted) screen.getLine(row);
	screen.clearDirty();
};

// Claude Code redrawing the lower half of the screen, and a full repaint (clear, alternate screen).
let half = `\x1b[${rows >> 1}A`;
for (let row = 0; row < rows >> 1; row++) half += `\x1b[2Ktoken streaming text 日本語 ${"y".repeat(Math.max(0, cols - 40))}\r\n`;
let full = "\x1b[H\x1b[2J";
for (let row = 0; row < rows; row++) full += `${"z".repeat(cols - 1)}\r\n`;

const time = (frame: string, read: () => void) => {
	const bytes = encode(frame);
	for (let i = 0; i < 30; i++) {
		screen.write(bytes);
		read();
	}
	const count = 200;
	let spent = 0;
	for (let i = 0; i < count; i++) {
		screen.write(bytes);
		const start = performance.now();
		read();
		spent += performance.now() - start;
	}
	return (spent / count).toFixed(2);
};

const patched = () => paintWithOneRead(screen as never, readDirtyRows, () => {});
console.log(`${cols}x${rows}, ms a frame spent reading rows (ghostty-web as is / one read a frame)`);
console.log(`half the screen changed: ${time(half, readDirtyRows)} / ${time(half, patched)}`);
console.log(`whole screen changed:    ${time(full, readDirtyRows)} / ${time(full, patched)}`);
