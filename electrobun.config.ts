import { existsSync, readdirSync } from "node:fs";
import type { ElectrobunConfig } from "electrobun";

// pdf.js needs its worker plus CMaps / standard fonts / wasm decoders at
// runtime (CMaps matter for Japanese PDFs). They are copied from node_modules
// into the view folder so the app works offline.
const PDFJS = "node_modules/pdfjs-dist";
const VENDOR = "views/mainview/vendor/pdfjs";

/** Copy every file of `from` (project-relative) into `to` (bundle-relative). */
function copyDir(from: string, to: string): Record<string, string> {
	const out: Record<string, string> = {};
	if (!existsSync(from)) return out;
	for (const name of readdirSync(from)) out[`${from}/${name}`] = `${to}/${name}`;
	return out;
}

// KaTeX (math in Markdown) needs its stylesheet and the fonts it references.
const KATEX = "node_modules/katex/dist";
const KATEX_VENDOR = "views/mainview/vendor/katex";

export default {
	app: {
		name: "Green",
		identifier: "dev.green.app",
		version: "0.1.0",
	},
	build: {
		mainProcess: "bun",
		bun: {
			entrypoint: "src/bun/index.ts",
			// bun-pty is only loaded on Windows, through a dynamic import, and it
			// locates its native library via BUN_PTY_LIB (see src/bun/pty.ts).
		},
		views: {
			mainview: {
				entrypoint: "src/mainview/index.ts",
				// The view bundles an editor, a PDF renderer and a diagram library;
				// minifying cuts what the webview has to parse on every launch.
				minify: true,
			},
		},
		copy: {
			"src/mainview/index.html": "views/mainview/index.html",
			"src/mainview/index.css": "views/mainview/index.css",
			"node_modules/highlight.js/styles/github-dark.min.css":
				"views/mainview/vendor/hljs.css",
			[`${PDFJS}/build/pdf.worker.min.mjs`]: `${VENDOR}/pdf.worker.min.mjs`,
			...copyDir(`${PDFJS}/cmaps`, `${VENDOR}/cmaps`),
			...copyDir(`${PDFJS}/standard_fonts`, `${VENDOR}/standard_fonts`),
			...copyDir(`${PDFJS}/wasm`, `${VENDOR}/wasm`),
			[`${KATEX}/katex.min.css`]: `${KATEX_VENDOR}/katex.min.css`,
			...copyDir(`${KATEX}/fonts`, `${KATEX_VENDOR}/fonts`),
			// Windows ConPTY backend (unused on macOS/Linux, ~1 MB each).
			"node_modules/bun-pty/rust-pty/target/release/rust_pty.dll":
				"native/rust_pty.dll",
			"node_modules/bun-pty/rust-pty/target/release/rust_pty_arm64.dll":
				"native/rust_pty_arm64.dll",
		},
		mac: { bundleCEF: false },
		linux: { bundleCEF: false },
		win: { bundleCEF: false },
	},
	runtime: {
		exitOnLastWindowClosed: true,
	},
} satisfies ElectrobunConfig;
