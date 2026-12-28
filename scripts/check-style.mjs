#!/usr/bin/env node
// The look is set in one place: the custom properties at the top of
// src/mainview/index.css. This finds colours, text sizes and corner radii
// written as raw values anywhere else, which a theme or a later change of the
// scale would pass by. Run as part of `npm run typecheck`.
//
// Not covered: colours that are data (the themes, a colour a person picked, the
// terminal's fallbacks), marked "style-ok" with the reason on the same line.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const view = join(root, "src/mainview");
const COLOUR = /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})\b|\b(?:rgb|hsl)a?\(/i;
const found = [];
const report = (file, line, what, text) => found.push(`${relative(root, file)}:${line}  ${what}: ${text.trim().slice(0, 120)}`);

const css = join(view, "index.css");
let inComment = false;
let inRoot = false;
for (const [index, raw] of readFileSync(css, "utf8").split("\n").entries()) {
	// Comments may name a value; only the rules count.
	let line = raw;
	if (inComment) {
		if (!line.includes("*/")) continue;
		line = line.slice(line.indexOf("*/") + 2);
		inComment = false;
	}
	line = line.replace(/\/\*.*?\*\//g, "");
	if (line.includes("/*")) {
		line = line.slice(0, line.indexOf("/*"));
		inComment = true;
	}
	if (line.startsWith(":root {")) inRoot = true;
	if (!inRoot) {
		const declarations = line.slice(line.indexOf("{") + 1);
		if (COLOUR.test(declarations)) report(css, index + 1, "colour", line);
		if (/\bfont(?:-size)?:[^;]*(?<![\w-])\d[\d.]*px(?!\/|\))/.test(declarations.replace(/\/\s*[\d.]+px/g, ""))) report(css, index + 1, "text size", line);
		if (/border-radius:[^;]*\b\d*[1-9]\d*(?:\.\d+)?px/.test(declarations.replace(/calc\([^;]*\)/g, ""))) report(css, index + 1, "corner radius", line);
	}
	if (inRoot && line.startsWith("}")) inRoot = false;
}

const scripts = readdirSync(view, { recursive: true, withFileTypes: true })
	.filter((entry) => entry.isFile() && entry.name.endsWith(".ts") && entry.name !== "smoke.ts")
	.map((entry) => join(entry.parentPath, entry.name));
for (const file of scripts) {
	for (const [index, line] of readFileSync(file, "utf8").split("\n").entries()) {
		if (/^\s*(?:\/\/|\*|\/\*)/.test(line) || line.includes("style-ok")) continue;
		// In quotes only: "#12" in a sentence or a private field is no colour.
		if (/["'`]#(?:[0-9a-f]{6}|[0-9a-f]{3})["'`]|["'`(\s](?:rgb|hsl)a?\(/i.test(line.replace(/\/\/.*$/, ""))) report(file, index + 1, "colour", line);
	}
}

if (found.length > 0) {
	console.error(`Raw values outside the design tokens (src/mainview/index.css, :root):\n${found.map((line) => `  ${line}`).join("\n")}`);
	process.exit(1);
}
console.log("style: every colour, text size and radius comes from a token");
