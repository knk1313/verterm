import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ElectrobunConfig } from "electrobun";

// The build does not load this file with the project as the working
// directory: anything read here is located from the file itself.
const PROJECT = dirname(fileURLToPath(import.meta.url));

// pdf.js needs its worker plus CMaps / standard fonts / wasm decoders at
// runtime (CMaps matter for Japanese PDFs). They are copied from node_modules
// into the view folder so the app works offline.
const PDFJS = "node_modules/pdfjs-dist";
const VENDOR = "views/mainview/vendor/pdfjs";

/**
 * Copy every file of `from` (project-relative) into `to` (bundle-relative).
 * A missing folder fails the build: after a dependency update moves it, the
 * app would otherwise ship without it and only break at runtime.
 */
function copyDir(from: string, to: string): Record<string, string> {
	const out: Record<string, string> = {};
	if (!existsSync(join(PROJECT, from))) throw new Error(`electrobun.config.ts: ${from} does not exist (run npm install, or update the path)`);
	for (const name of readdirSync(join(PROJECT, from))) out[`${from}/${name}`] = `${to}/${name}`;
	return out;
}

// KaTeX (math in Markdown) needs its stylesheet and the fonts it references.
const KATEX = "node_modules/katex/dist";
const KATEX_VENDOR = "views/mainview/vendor/katex";

// The version lives in package.json only (the app also logs it, src/bun/index.ts).
const { version } = JSON.parse(readFileSync(join(PROJECT, "package.json"), "utf8")) as { version: string };

export default {
	app: {
		name: "verTerm",
		identifier: "dev.verterm.app",
		version,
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
		// The app icon: made from assets/icon-source.jpeg by scripts/make-icon.swift.
		mac: {
			bundleCEF: false,
			icons: "assets/icon.iconset",
			// scripts/build.mjs sets it for the release build. Other builds are left
			// unsigned, unless the variable is exported in the shell.
			codesign: Boolean(process.env.ELECTROBUN_DEVELOPER_ID),
			// Signing turns on the hardened runtime, which refuses what is not listed.
			entitlements: {
				// What Bun's own signature carries.
				"com.apple.security.cs.allow-jit": true,
				"com.apple.security.cs.allow-unsigned-executable-memory": true,
				"com.apple.security.cs.disable-executable-page-protection": true,
				"com.apple.security.cs.allow-dyld-environment-variables": true,
				"com.apple.security.cs.disable-library-validation": true,
				// Commands run in the terminal act under the app's permissions:
				// the microphone, and controlling other apps (osascript).
				"com.apple.security.device.audio-input": true,
				"com.apple.security.automation.apple-events": true,
			},
		},
		linux: { bundleCEF: false, icon: "assets/icon.png" },
		// Windows takes a PNG of at most 256 px (Hutch converts it to ICO).
		win: { bundleCEF: false, icon: "assets/icon-256.png" },
	},
	scripts: {
		// Adds the usage descriptions (microphone, controlling other apps) to
		// Info.plist, so macOS asks for permission when a command run in the
		// terminal needs it (macOS only).
		postBuild: "scripts/mac-info-plist.mjs",
		// Again after wrapping: it writes the outer app's Info.plist anew.
		postWrap: "scripts/mac-info-plist.mjs",
	},
	runtime: {
		exitOnLastWindowClosed: true,
	},
} satisfies ElectrobunConfig;
