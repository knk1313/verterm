// Markdown -> HTML, with fenced-code highlighting, KaTeX math ($...$ and
// $$...$$), Mermaid diagrams, task-list checkboxes and heading anchors.

import katex from "katex";
import MarkdownIt from "markdown-it";
import { h, textButton } from "../dom";
import { copyText } from "../overlay";
import { escapeHtml, highlight } from "./shared";

function renderMath(tex: string, displayMode: boolean): string {
	try {
		return katex.renderToString(tex, { displayMode, throwOnError: false, output: "html" });
	} catch (error) {
		return `<code class="math-error">${escapeHtml(String(error))}</code>`;
	}
}

// The parser states are taken from the rulers' own signatures rather than
// imported by path: markdown-it 15 ships its own types and no longer has the
// lib/ files that @types/markdown-it (for 14) declared.
type InlineState = Parameters<Parameters<typeof markdown.inline.ruler.after>[2]>[0];
type BlockState = Parameters<Parameters<typeof markdown.block.ruler.after>[2]>[0];

/** Inline math: $x^2$. A "$" followed by a space or digit-only price is left alone. */
function mathInline(state: InlineState, silent: boolean): boolean {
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
function mathBlock(state: BlockState, startLine: number, endLine: number, silent: boolean): boolean {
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
// Math leaves the Markdown renderer as its source in a placeholder; KaTeX's
// output (which relies on inline styles) is put in after sanitize().
markdown.renderer.rules.math_inline = (tokens, index) => `<span class="math-inline">${escapeHtml(tokens[index]!.content)}</span>`;
markdown.renderer.rules.math_block = (tokens, index) => `<div class="math-block">${escapeHtml(tokens[index]!.content)}</div>\n`;

export interface Heading {
	level: number;
	text: string;
	id: string;
}

let mermaidReady: Promise<typeof import("mermaid").default> | null = null;
let mermaidCounter = 0;
/** The colours mermaid was last set up with (see diagramColors). */
let mermaidColors = "";
/**
 * Rendered diagrams by colours and source text. A preview is re-rendered on
 * every save (an agent may rewrite the file many times a minute); unchanged
 * diagrams must not be laid out again or flash.
 */
const mermaidCache = new Map<string, string>();
const MERMAID_CACHE_SIZE = 60;
/** What each figure shows, to draw it again in other colours. */
const drawnDiagrams = new WeakMap<Element, { source: string; colors: string }>();

/** Diagrams' colours in the app's theme as it is now, as JSON: mermaid's themeVariables, and what the cache is keyed by. */
function diagramColors(): string {
	const css = getComputedStyle(document.documentElement);
	const color = (name: string) => css.getPropertyValue(name).trim();
	// Neutral boxes on the app's surfaces; the accent only outlines them.
	return JSON.stringify({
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
	});
}

const cacheKey = (colors: string, source: string) => `${colors}\n${source}`;

/** Show a rendered diagram in `figure`. */
function showDiagram(figure: HTMLElement, svg: string, source: string, colors: string) {
	figure.innerHTML = svg;
	drawnDiagrams.set(figure, { source, colors });
}

/** Lay a diagram out in today's colours and show it in `figure`. Throws when its text is not a diagram. The library is loaded on first use. */
async function drawDiagram(figure: HTMLElement, source: string) {
	mermaidReady ??= import("mermaid").then(({ default: mermaid }) => mermaid);
	const mermaid = await mermaidReady;
	for (;;) {
		const colors = diagramColors();
		let svg = mermaidCache.get(cacheKey(colors, source));
		if (svg === undefined) {
			if (mermaidColors !== colors) {
				// "strict": diagram text cannot inject HTML or click handlers.
				mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: "base", themeVariables: JSON.parse(colors) as Record<string, string | boolean> });
				mermaidColors = colors;
			}
			svg = (await mermaid.render(`verterm-mermaid-${++mermaidCounter}`, source)).svg;
			// The theme was switched meanwhile (a colour being dragged in the settings): once more, in the new one.
			if (diagramColors() !== colors) continue;
			if (mermaidCache.size >= MERMAID_CACHE_SIZE) mermaidCache.delete(mermaidCache.keys().next().value!);
			mermaidCache.set(cacheKey(colors, source), svg);
		}
		showDiagram(figure, svg, source, colors);
		return;
	}
}

/** Replace ```mermaid blocks with rendered SVG. */
async function renderMermaid(article: HTMLElement) {
	for (const block of article.querySelectorAll<HTMLElement>("pre.mermaid-source")) {
		const figure = h("div.mermaid-diagram");
		try {
			await drawDiagram(figure, block.textContent ?? "");
		} catch (error) {
			figure.append(h("div.viewer-error", null, `Mermaid: ${error instanceof Error ? error.message : String(error)}`));
		}
		block.replaceWith(figure);
	}
}

/** Draw the diagrams under `root` again, each in its place, if the theme's colours changed since. */
export async function recolorDiagrams(root: ParentNode) {
	for (const figure of root.querySelectorAll<HTMLElement>(".mermaid-diagram")) {
		const drawn = drawnDiagrams.get(figure);
		if (drawn && drawn.colors !== diagramColors()) await drawDiagram(figure, drawn.source).catch(console.error);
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

// Raw HTML in Markdown is untrusted, and the preview shares its origin with
// the app's API, so only what is listed here survives. Everything else is
// unwrapped (its text stays) or, for the elements in REMOVED, dropped whole.
const ALLOWED_TAGS = new Set(
	"a abbr b blockquote br caption center code col colgroup dd del details div dl dt em figcaption figure h1 h2 h3 h4 h5 h6 hr i img input ins kbd li mark ol p pre q rp rt ruby s samp section small span strike strong sub summary sup table tbody td tfoot th thead tr tt u ul var".split(" "),
);
const REMOVED = "script, style, iframe, frame, frameset, object, embed, applet, link, meta, base, form, button, textarea, select, option, svg, math, audio, video, source, track, template, slot, noscript, map, area, canvas, dialog, title, head";
const ALLOWED_ATTRIBUTES = new Set("href src alt title width height align valign colspan rowspan start open type checked disabled lang dir class".split(" "));
/** Classes our own renderer emits; anything else could dress content up as part of the app. */
const ALLOWED_CLASS = /^(hljs(-[\w-]+)?|language-[\w+#.-]*|mermaid-source|math-inline|math-block)$/;

/** True for http(s), mailto and in-page / relative URLs; `image` also allows inline bitmaps. */
function safeUrl(value: string, image: boolean): boolean {
	// Parsed the way the browser will parse it (which ignores tabs, newlines
	// and leading control characters), not matched as text.
	let url: URL;
	try {
		url = new URL(value, "https://relative.invalid/");
	} catch {
		return false;
	}
	if (url.protocol === "http:" || url.protocol === "https:") return true;
	if (image) return /^data:image\/(png|jpeg|gif|webp);base64,/i.test(value.trim());
	return url.protocol === "mailto:";
}

/**
 * Rendered Markdown reduced to the allow-list above. Parsed in a <template>,
 * whose content is inert, so nothing loads or runs before it is cleaned.
 * No ids or names survive (they could shadow the app's own elements and the
 * document's properties); what in-page links may point to gets a data attribute instead.
 */
function sanitize(html: string, remoteImages: boolean): DocumentFragment {
	const template = document.createElement("template");
	template.innerHTML = html;
	const content = template.content;
	for (const el of content.querySelectorAll(REMOVED)) el.remove();
	const walker = document.createTreeWalker(content, NodeFilter.SHOW_COMMENT);
	const comments: Node[] = [];
	while (walker.nextNode()) comments.push(walker.currentNode);
	for (const comment of comments) comment.parentNode?.removeChild(comment);
	for (const el of [...content.querySelectorAll("*")]) {
		const tag = el.localName;
		if (!ALLOWED_TAGS.has(tag) || el.namespaceURI !== "http://www.w3.org/1999/xhtml") {
			el.replaceWith(...el.childNodes); // children were collected above and are checked in turn
			continue;
		}
		// <a name="usage">, <h2 id="usage">: where "#usage" goes (see findAnchor).
		const target = el.getAttribute("id") || (tag === "a" && el.getAttribute("name"));
		for (const { name, value } of [...el.attributes]) {
			const lower = name.toLowerCase();
			let keep = ALLOWED_ATTRIBUTES.has(lower);
			// "note.md:12" is a file and a line, not a URL of the scheme "note.md".
			if (keep && lower === "href" && tag === "a" && /^[\w-]+(\.[\w-]+)+:\d+(:\d+)?$/.test(value)) {
				el.setAttribute(name, `./${value}`);
				continue;
			}
			if (keep && lower === "href") keep = tag === "a" && safeUrl(value, false);
			if (keep && lower === "src") keep = tag === "img" && safeUrl(value, true);
			if (keep && (lower === "type" || lower === "checked" || lower === "disabled")) keep = tag === "input";
			if (!keep) el.removeAttribute(name);
		}
		if (target) (el as HTMLElement).dataset.target = target.toLowerCase();
		if (el.hasAttribute("class")) {
			const classes = [...el.classList].filter((name) => ALLOWED_CLASS.test(name));
			if (classes.length > 0) el.className = classes.join(" ");
			else el.removeAttribute("class");
		}
		// Task-list checkboxes are the only form controls that stay, and they are read-only.
		if (el instanceof HTMLInputElement) {
			if (el.type === "checkbox") el.disabled = true;
			else el.remove();
		}
		// Loading a remote image must not tell its server which app page asked.
		if (el instanceof HTMLImageElement) el.referrerPolicy = "no-referrer";
		// Still in the inert template: an image taken out here is never asked for.
		if (!remoteImages && el instanceof HTMLImageElement) {
			const src = el.getAttribute("src") ?? "";
			if (/^data:/i.test(src.trim())) continue;
			const link = el.ownerDocument.createElement(src && !el.closest("a") ? "a" : "span");
			if (link.localName === "a") link.setAttribute("href", src);
			link.textContent = `画像: ${el.alt || src}`;
			el.replaceWith(link);
		}
	}
	return content;
}

/**
 * A heading's name in "#..." links, as GitHub makes it: letters, digits, "_" and "-" stay, each
 * space becomes a "-" ("A & B" is "a--b"). Tables of contents are written for GitHub's names.
 */
export const headingSlug = (text: string) =>
	text.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc}\s-]/gu, "").replace(/\s/g, "-") || "section";

/** Where the in-page link "#name" goes in a rendered document: a heading, or an element the document named itself. */
export function findAnchor(root: ParentNode, name: string): Element | null {
	const quoted = CSS.escape(name.toLowerCase());
	return root.querySelector(`[data-anchor="${quoted}"]`) ?? root.querySelector(`[data-target="${quoted}"]`);
}

/** A "コピー" button on each code block. */
export function addCopyButtons(article: HTMLElement) {
	for (const block of article.querySelectorAll<HTMLElement>("pre.hljs")) {
		const button = textButton(
			"コピー",
			() => {
				void copyText(block.querySelector("code")?.textContent ?? "");
				button.textContent = "コピーしました";
				setTimeout(() => (button.textContent = "コピー"), 1500);
			},
			{ className: "copy-code", attrs: { title: "コードをコピー" } },
		);
		block.append(button);
	}
}

/** `remoteImages: false`: pictures (other than data: ones) are shown as links, and nothing is fetched. */
export function renderMarkdown(source: string, { remoteImages = true } = {}): RenderedMarkdown {
	const { meta, body } = splitFrontMatter(source);
	const article = h("article.markdown-body");
	article.append(sanitize(markdown.render(body), remoteImages));
	for (const math of article.querySelectorAll<HTMLElement>(".math-inline, .math-block")) {
		math.innerHTML = renderMath(math.textContent ?? "", math.classList.contains("math-block"));
	}
	if (meta !== null) {
		// Shown as what it is (metadata), not as a rule followed by a stray paragraph.
		article.prepend(h("pre.front-matter", { html: highlight(meta, "yaml") }));
	}

	// Heading ids for the outline and for in-page #links.
	const used = new Map<string, number>();
	const headings: Heading[] = [];
	for (const element of article.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6")) {
		const text = element.textContent ?? "";
		const slug = headingSlug(text);
		const seen = used.get(slug) ?? 0;
		used.set(slug, seen + 1);
		// A data attribute, not an id: ids from a document could shadow the app's own.
		const anchor = seen ? `${slug}-${seen}` : slug;
		element.dataset.anchor = anchor;
		headings.push({ level: Number(element.tagName[1]), text, id: anchor });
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
	const colors = diagramColors();
	for (const block of article.querySelectorAll<HTMLElement>("pre.mermaid-source")) {
		const source = block.textContent ?? "";
		const cached = mermaidCache.get(cacheKey(colors, source));
		if (cached === undefined) continue;
		const figure = h("div.mermaid-diagram");
		showDiagram(figure, cached, source, colors);
		block.replaceWith(figure);
	}

	return { article, headings, settled: renderMermaid(article).catch(console.error) };
}
