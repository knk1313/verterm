// Markdown tab: rendered preview (with outline and find) or the editable source.

import { h, iconButton } from "../dom";
import { createFindBar } from "../findbar";
import { iconFor, icons } from "../icons";
import type { TabView } from "../layout";
import { copyText } from "../overlay";
import { baseName, dirName, joinPath } from "../paths";
import { createFileEditor } from "./editor";
import { findAnchor, type Heading, recolorDiagrams, renderMarkdown } from "./markdown-render";
import { fileKey, type ViewerContext } from "./shared";

export interface MarkdownTab extends TabView {
	/** Resolves when the current preview is fully drawn (diagrams included). */
	settled(): Promise<void>;
	setMode(mode: "preview" | "source"): void;
	setText(text: string): void;
}

/** decodeURIComponent, or the text unchanged when it is not valid percent-encoding ("50%.png"). */
function decodePath(text: string): string {
	try {
		return decodeURIComponent(text);
	} catch {
		return text;
	}
}

export function createMarkdownTab(path: string, ctx: ViewerContext): MarkdownTab {
	const preview = h("div.viewer-scroll");
	const outline = h("nav.outline", { hidden: true });
	const toggle = h("div.segmented");
	const editor = createFileEditor(path, ctx, () => {
		view.dirty = editor.dirty;
		ctx.changed(view);
	});
	const outlineButton = iconButton(icons.outline, "目次", () => {
		outline.hidden = !outline.hidden;
		outlineButton.setAttribute("aria-expanded", String(!outline.hidden));
	});
	outlineButton.setAttribute("aria-expanded", "false");
	const body = h("div.markdown-layout", null, preview, outline, editor.el);
	// The editor's banner sits above both modes: the preview hides the editor itself.
	const el = h("div.viewer", null, h("div.viewer-bar", null, h("span.viewer-path", null, path), outlineButton, toggle), editor.banner, body);
	const find = createFindBar(el, () => preview);
	let mode: "preview" | "source" = "preview";
	let settled: Promise<void> = Promise.resolve();
	let rendered: string | null = null;

	const drawOutline = (headings: Heading[]) => {
		outline.replaceChildren(
			...(headings.length
				? headings.map((heading) =>
						h(
							"button.outline-item",
							{
								style: `padding-left:${10 + (heading.level - 1) * 12}px`,
								onClick: () => preview.querySelector(`[data-anchor="${CSS.escape(heading.id)}"]`)?.scrollIntoView({ block: "start" }),
							},
							heading.text,
						),
					)
				: [h("div.tree-empty", null, "見出しがありません")]),
		);
	};

	const onLinkClick = (event: MouseEvent) => {
		const anchor = (event.target as HTMLElement).closest("a, area");
		if (!anchor) return;
		event.preventDefault();
		const href = anchor.getAttribute("href") ?? "";
		if (/^https?:/i.test(href)) {
			window.open(href); // the built-in browser (see index.ts)
		} else if (href.startsWith("#")) {
			findAnchor(preview, decodePath(href.slice(1)))?.scrollIntoView();
		} else if (!/^[a-z][a-z0-9+.-]*:/i.test(href)) {
			const target = joinPath(dirName(path), decodePath(href.split(/[?#]/)[0]!));
			if (target) ctx.openFile(target);
		}
	};

	/** Render the editor's current text (unsaved edits included). */
	const drawPreview = () => {
		const source = editor.text();
		if (source === rendered) return;
		const scroll = preview.scrollTop;
		const result = renderMarkdown(source);
		// Relative images are loaded from the workspace through the file API.
		for (const image of result.article.querySelectorAll("img")) {
			// An image that cannot be loaded (offline, a private badge) shows its alt text, not a broken-image box.
			image.addEventListener("error", () => image.replaceWith(h("span.image-missing", null, image.alt || "画像")), { once: true });
			const src = image.getAttribute("src") ?? "";
			if (/^(https?:|data:)/i.test(src)) continue;
			const target = joinPath(dirName(path), decodePath(src.split(/[?#]/)[0]!));
			if (target === null) image.removeAttribute("src");
			else image.src = ctx.files.fileUrl(target);
		}
		// Copy button on each code block.
		for (const block of result.article.querySelectorAll<HTMLElement>("pre.hljs")) {
			const button = h("button.copy-code", { title: "コードをコピー" }, "コピー");
			button.addEventListener("click", () => {
				void copyText(block.querySelector("code")?.textContent ?? "");
				button.textContent = "コピーしました";
				setTimeout(() => (button.textContent = "コピー"), 1500);
			});
			block.append(button);
		}
		result.article.addEventListener("click", onLinkClick);
		preview.replaceChildren(result.article);
		// Only now: a render that threw part-way is tried again next time.
		rendered = source;
		preview.scrollTop = scroll;
		drawOutline(result.headings);
		settled = result.settled;
	};

	const setMode = (next: "preview" | "source") => {
		mode = next;
		toggle.replaceChildren(
			...(["preview", "source"] as const).map((each) =>
				h(
					`button${each === mode ? ".active" : ""}`,
					{ "aria-pressed": String(each === mode), onClick: () => setMode(each) },
					each === "preview" ? "プレビュー" : "編集",
				),
			),
		);
		el.dataset.mode = mode;
		outlineButton.hidden = mode !== "preview";
		if (mode === "preview") drawPreview();
		else {
			find.close();
			editor.focus();
		}
	};
	setMode("preview");

	const view: MarkdownTab = {
		kind: "markdown",
		title: baseName(path),
		icon: iconFor(path),
		path,
		key: fileKey(ctx.files.id, path),
		rootId: ctx.files.id,
		state: () => ({ kind: "file", path }),
		el,
		settled: () => settled,
		setMode,
		setText: (text) => editor.setText(text),
		async reload() {
			await editor.load();
			if (mode !== "preview") return;
			// No text to preview (the file is missing, too large or binary): the reason is in
			// the editor's place, which the preview hides. Show that side instead of a blank tab.
			if (editor.loaded) drawPreview();
			else setMode("source");
		},
		save: () => editor.save(),
		find: () => (mode === "preview" ? find.open() : editor.find()),
		focus: () => {
			if (mode === "source") editor.focus();
		},
		goToLine(line, column, length) {
			setMode("source");
			editor.goToLine(line, column, length);
		},
		// Everything else in the preview takes the theme from the stylesheet; diagrams hold their colours.
		configChanged: () => void (settled = settled.then(() => recolorDiagrams(preview))),
		dispose: () => editor.dispose(),
	};
	return view;
}
