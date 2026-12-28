// Image tab with zoom (buttons, or Ctrl/Cmd + wheel).

import { h, iconButton, textButton } from "../dom";
import { iconFor, icons } from "../icons";
import type { TabView } from "../layout";
import { baseName } from "../paths";
import { errorBox, fileKey, type ViewerContext } from "./shared";

export function createImageTab(path: string, ctx: ViewerContext): TabView {
	const body = h("div.viewer-scroll.image-view");
	const info = h("span.pdf-info");
	let image: HTMLImageElement | null = null;
	let zoom: number | "fit" = "fit";

	const apply = () => {
		if (!image) return;
		body.classList.toggle("fit", zoom === "fit");
		image.style.width = zoom === "fit" ? "" : `${image.naturalWidth * zoom}px`;
		const shown = zoom === "fit" ? image.clientWidth / (image.naturalWidth || 1) : zoom;
		info.textContent = image.naturalWidth
			? `${image.naturalWidth}×${image.naturalHeight} · ${Math.round(shown * 100)}%`
			: "";
	};
	const step = (factor: number) => {
		if (!image) return;
		const current = zoom === "fit" ? image.clientWidth / (image.naturalWidth || 1) : zoom;
		zoom = Math.min(16, Math.max(0.05, current * factor));
		apply();
	};
	body.addEventListener(
		"wheel",
		(event) => {
			if (!event.ctrlKey && !event.metaKey) return;
			event.preventDefault();
			step(event.deltaY < 0 ? 1.1 : 1 / 1.1);
		},
		{ passive: false },
	);

	const el = h(
		"div.viewer",
		null,
		h(
			"div.viewer-bar",
			null,
			h("span.viewer-path", null, path),
			info,
			iconButton(icons.minus, "縮小", () => step(1 / 1.25)),
			iconButton(icons.plus, "拡大", () => step(1.25)),
			textButton("100%", () => ((zoom = 1), apply()), { attrs: { title: "実寸" } }),
			iconButton(icons.fit, "ウィンドウに合わせる", () => ((zoom = "fit"), apply())),
		),
		body,
	);

	return {
		kind: "image",
		title: baseName(path),
		icon: iconFor(path),
		path,
		key: fileKey(ctx.files.id, path),
		rootId: ctx.files.id,
		state: () => ({ kind: "file", path }),
		el,
		zoom(direction) {
			if (direction === 0) {
				zoom = "fit";
				apply();
			} else {
				step(direction > 0 ? 1.25 : 1 / 1.25);
			}
		},
		onShow: apply,
		async reload() {
			// The timestamp defeats the webview's memory cache after an edit.
			const next = h("img", { alt: path, src: `${ctx.files.fileUrl(path)}&v=${Date.now()}` });
			next.addEventListener("load", apply);
			next.addEventListener("error", () => body.replaceChildren(errorBox("画像を読み込めません")));
			image = next;
			body.replaceChildren(next);
		},
	};
}
