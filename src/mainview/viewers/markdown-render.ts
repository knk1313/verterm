// Markdown -> HTML, with fenced-code highlighting, KaTeX math ($...$ and
// $$...$$), Mermaid diagrams, task-list checkboxes and heading anchors.

import katex from "katex";
import MarkdownIt from "markdown-it";
import type StateBlock from "markdown-it/lib/rules_block/state_block.mjs";
import type StateInline from "markdown-it/lib/rules_inline/state_inline.mjs";
import { h } from "../dom";
import { escapeHtml, highlight } from "./shared";

function renderMath(tex: string, displayMode: boolean): string {
	try {
		return katex.renderToString(tex, { displayMode, throwOnError: false, output: "html" });
	} catch (error) {
		return `<code class="math-error">${escapeHtml(String(error))}</code>`;
	}
}

/** Inline math: $x^2$. A "$" followed by a space or digit-only price is left alone. */
function mathInline(state: StateInline, silent: boolean): boolean {
	if (state.src[state.pos] !== "$" || state.src[state.pos + 1] === "$") return false;
	const start = state.pos + 1;
	if (/\s/.test(state.src[start] ?? " ")) return false;
	let end = start;
	while ((end = state.src.indexOf("$", end)) !== -1 && state.src[end - 1] === "\\") end++;
	if (end === -1 || end === start || /\s/.test(state.src[end - 1]!) || /\d/.test(state.src[end + 1] ?? "")) return false;
	if (!silent) {
		const token = state.push("math_inline", "math", 0);
		token.content = state.src.slice(start, end);
	}
	state.pos = end + 1;
	return true;
}

/** Display math: a block delimited by lines starting / ending with $$. */
function mathBlock(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
	const lineText = (line: number) => state.src.slice(state.bMarks[line]! + state.tShift[line]!, state.eMarks[line]);
	const first = lineText(startLine);
	if (!first.startsWith("$$")) return false;
	if (silent) return true;

	let content = first.slice(2);
	let line = startLine;
	let closed = content.trimEnd().endsWith("$$");
	if (closed) content = content.trimEnd().slice(0, -2);
	while (!closed && ++line < endLine) {
		const text = lineText(line);
		if (text.trimEnd().endsWith("$$")) {
			content += `\n${text.trimEnd().slice(0, -2)}`;
			closed = true;
		} else {
			content += `\n${text}`;
		}
	}
	if (!closed) return false;
	const token = state.push("math_block", "math", 0);
	token.block = true;
	token.content = content.trim();
	token.map = [startLine, line + 1];
	state.line = line + 1;
	return true;
}

// READMEs lean on raw HTML (<div align="center">, <img width>, <details>,
// comments), so it is rendered, but only after sanitize() below.
const markdown = new MarkdownIt({
	html: true,
	linkify: true,
	highlight(code, language) {
		if (language === "mermaid") return `<pre class="mermaid-source">${escapeHtml(code)}</pre>`;
		return `<pre class="hljs"><code class="hljs language-${escapeHtml(language)}">${highlight(code, language)}</code></pre>`;
	},
});
markdown.inline.ruler.after("escape", "math_inline", mathInline);
markdown.block.ruler.after("blockquote", "math_block", mathBlock, {
	alt: ["paragraph", "reference", "blockquote", "list"],
});
markdown.renderer.rules.math_inline = (tokens, index) => renderMath(tokens[index]!.content, false);
markdown.renderer.rules.math_block = (tokens, index) => `<div class="math-block">${renderMath(tokens[index]!.content, true)}</div>\n`;

export interface Heading {
	level: number;
	text: string;
	id: string;
}

let mermaidReady: Promise<typeof import("mermaid").default> | null = null;
let mermaidCounter = 0;
/**
 * Rendered diagrams by source text. A preview is re-rendered on every save
 * (an agent may rewrite the file many times a minute); unchanged diagrams
 * must not be laid out again or flash.
 */
const mermaidCache = new Map<string, string>();
const MERMAID_CACHE_SIZE = 60;

/** Replace ```mermaid blocks with rendered SVG. The library is loaded on first use. */
async function renderMermaid(article: HTMLElement) {
	const blocks = [...article.querySelectorAll<HTMLElement>("pre.mermaid-source")];
	if (blocks.length === 0) return;
	mermaidReady ??= import("mermaid").then(({ default: mermaid }) => {
		const css = getComputedStyle(document.documentElement);
		const color = (name: string) => css.getPropertyValue(name).trim();
		mermaid.initialize({
			startOnLoad: false,
			// "strict": diagram text cannot inject HTML or click handlers.
			securityLevel: "strict",
			theme: "base",
			// Neutral boxes on the app's surfaces; the accent only outlines them.
			themeVariables: {
				darkMode: true,
				background: color("--bg"),
				primaryColor: color("--surface-raised"),
				primaryTextColor: color("--text"),
				primaryBorderColor: color("--accent"),
				secondaryColor: color("--surface"),
				tertiaryColor: color("--surface"),
				lineColor: color("--text-muted"),
				textColor: color("--text"),
				fontFamily: css.getPropertyValue("--sans"),
			},
		});
		return mermaid;
	});
	const mermaid = await mermaidReady;
	for (const block of blocks) {
		const figure = h("div.mermaid-diagram");
		const source = block.textContent ?? "";
		try {
			let svg = mermaidCache.get(source);
			if (svg === undefined) {
				svg = (await mermaid.render(`green-mermaid-${++mermaidCounter}`, source)).svg;
				if (mermaidCache.size >= MERMAID_CACHE_SIZE) mermaidCache.delete(mermaidCache.keys().next().value!);
				mermaidCache.set(source, svg);
			}
			figure.innerHTML = svg;
		} catch (error) {
			figure.append(h("div.viewer-error", null, `Mermaid: ${error instanceof Error ? error.message : String(error)}`));
		}
		block.replaceWith(figure);
	}
}

export interface RenderedMarkdown {
	article: HTMLElement;
	headings: Heading[];
	/** Resolves when asynchronous parts (Mermaid) have been drawn. */
	settled: Promise<void>;
}

/** Split off a leading YAML front matter block ("---" ... "---"). */
function splitFrontMatter(source: string): { meta: string | null; body: string } {
	const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(source);
	return match ? { meta: match[1]!, body: source.slice(match[0].length) } : { meta: null, body: source };
}

const DROPPED = "script, style, iframe, frame, object, embed, link, meta, base, form, button, textarea, select, svg, math, audio, video, source, template, slot, noscript";
const URL_ATTRIBUTES = new Set(["href", "src", "srcset", "poster", "action", "formaction", "xlink:href"]);

/**
 * Rendered Markdown with nothing that can run or reach out on its own:
 * no scripts, embedded documents or forms, no event handlers, no inline
 * styles, and only http(s), mailto, in-page and relative links. Parsed in a
 * <template>, whose content is inert, so nothing loads before it is cleaned.
 */
function sanitize(html: string): DocumentFragment {
	const template = document.createElement("template");
	template.innerHTML = html;
	const content = template.content;
	for (const el of content.querySelectorAll(DROPPED)) el.remove();
	const walker = document.createTreeWalker(content, NodeFilter.SHOW_COMMENT);
	const comments: Node[] = [];
	while (walker.nextNode()) comments.push(walker.currentNode);
	for (const comment of comments) comment.parentNode?.removeChild(comment);
	// Task-list checkboxes are the only form controls that stay, and they are read-only.
	for (const input of content.querySelectorAll("input")) {
		if (input.type === "checkbox") input.disabled = true;
		else input.remove();
	}
	for (const el of content.querySelectorAll("*")) {
		for (const { name, value } of [...el.attributes]) {
			const lower = name.toLowerCase();
			const unsafeUrl = URL_ATTRIBUTES.has(lower) && /^\s*(?!https?:|mailto:|data:image\/(?:png|jpeg|gif|webp);)[a-z][a-z0-9+.-]*:/i.test(value);
			if (lower.startsWith("on") || lower === "style" || lower === "srcdoc" || unsafeUrl) el.removeAttribute(name);
		}
	}
	return content;
}

export function renderMarkdown(source: string): RenderedMarkdown {
	const { meta, body } = splitFrontMatter(source);
	const article = h("article.markdown-body");
	article.append(sanitize(markdown.render(body)));
	if (meta !== null) {
		// Shown as what it is (metadata), not as a rule followed by a stray paragraph.
		article.prepend(h("pre.front-matter", { html: highlight(meta, "yaml") }));
	}

	// Heading ids for the outline and for in-page #links.
	const used = new Map<string, number>();
	const headings: Heading[] = [];
	for (const element of article.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6")) {
		const text = element.textContent ?? "";
		const slug = text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, "").replace(/\s+/g, "-") || "section";
		const seen = used.get(slug) ?? 0;
		used.set(slug, seen + 1);
		element.id = seen ? `${slug}-${seen}` : slug;
		headings.push({ level: Number(element.tagName[1]), text, id: element.id });
	}

	// "- [ ] todo" / "- [x] done" -> checkboxes (display only).
	for (const item of article.querySelectorAll("li")) {
		const first = item.firstChild?.nodeType === Node.TEXT_NODE ? item.firstChild : item.querySelector(":scope > p")?.firstChild;
		const match = first?.nodeType === Node.TEXT_NODE ? /^\[([ xX])\]\s+/.exec(first.nodeValue ?? "") : null;
		if (!first || !match) continue;
		first.nodeValue = (first.nodeValue ?? "").slice(match[0].length);
		const box = h("input", { type: "checkbox", disabled: true, checked: match[1] !== " " });
		first.parentNode?.insertBefore(box, first);
		item.classList.add("task");
	}

	// A cached diagram goes in synchronously, so a re-render never shows its source.
	for (const block of article.querySelectorAll<HTMLElement>("pre.mermaid-source")) {
		const cached = mermaidCache.get(block.textContent ?? "");
		if (cached !== undefined) block.replaceWith(h("div.mermaid-diagram", { html: cached }));
	}

	return { article, headings, settled: renderMermaid(article).catch(console.error) };
}
