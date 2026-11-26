// Built-in browser tab.
//
// Inside Electrobun the page is an <electrobun-webview>: a real, separate
// native webview positioned over this element, so any site works. Because it
// is drawn above the HTML, it has to be hidden explicitly whenever its tab is
// not in front or an overlay (menu, quick open) is showing.
//
// Outside Electrobun (the custom element is missing) it falls back to an
// <iframe>, which cannot show sites that forbid framing.

import { api } from "../api";
import { h, iconButton } from "../dom";
import { icons } from "../icons";
import type { TabView } from "../layout";
import { onOverlayChange } from "../overlay";
import type { ViewerContext } from "./shared";

interface WebviewElement extends HTMLElement {
	loadURL(url: string): void;
	reload(): void;
	goBack(): void;
	goForward(): void;
	toggleHidden(hidden?: boolean): void;
	syncDimensions(force?: boolean): void;
	/** True when the page runs without Electrobun's internal RPC bridge. */
	readonly sandbox: boolean;
	on(event: string, listener: (event: CustomEvent) => void): void;
}

export interface BrowserTab extends TabView {
	navigate(url: string): void;
	/** "webview" inside Electrobun, "iframe" in the fallback. */
	readonly engine: "webview" | "iframe";
	/** Resolves with the URL of the first completed navigation. */
	loaded: Promise<string>;
}

/** "localhost:3000" -> "http://localhost:3000", "example.com" -> "https://example.com". */
function normalizeUrl(input: string): string {
	const text = input.trim();
	if (!text || /^about:/i.test(text)) return "about:blank";
	if (/^https?:\/\//i.test(text)) return text;
	// Other schemes (file:, custom app links) are not for this browser, also
	// not when they come from a saved session.
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text) || /^(file|javascript|data|blob|vbscript):/i.test(text)) return "about:blank";
	if (/^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(text)) return `http://${text}`;
	if (/^[^\s/]+\.[^\s/]+/.test(text)) return `https://${text}`;
	return `https://duckduckgo.com/?q=${encodeURIComponent(text)}`;
}

function titleOf(url: string): string {
	if (url === "about:blank") return "新しいタブ";
	try {
		return new URL(url).host || url;
	} catch {
		return url;
	}
}

/**
 * The URL carried by a navigation event. Depending on the platform the detail
 * is the URL itself (WKWebView), a JSON string like {"url": "..."} (WebView2),
 * or an object.
 */
function navigatedUrl(detail: unknown): string | undefined {
	let value = detail;
	if (typeof value === "string" && value.trimStart().startsWith("{")) {
		try {
			value = JSON.parse(value);
		} catch {
			return undefined;
		}
	}
	if (typeof value === "string") return value || undefined;
	const url = (value as { url?: unknown } | null)?.url;
	return typeof url === "string" && url ? url : undefined;
}

let counter = 0;

export function createBrowserTab(initialUrl: string, ctx: ViewerContext): BrowserTab {
	const address = h("input.address", { type: "text", spellcheck: "false", placeholder: "URL または検索語" });
	const surface = h("div.browser-surface");
	const useWebview = customElements.get("electrobun-webview") !== undefined;
	let current = normalizeUrl(initialUrl);
	let shown = false;
	let disposed = false;
	let overlay = false;
	let resolveLoaded!: (url: string) => void;
	const loaded = new Promise<string>((resolve) => {
		resolveLoaded = resolve;
	});

	const display = (url: string) => (url === "about:blank" ? "" : url);
	const setUrl = (url: string) => {
		current = url;
		if (document.activeElement !== address) address.value = display(url);
		if (view.title !== titleOf(url)) {
			view.title = titleOf(url);
			ctx.changed(view);
		}
	};

	let webview: WebviewElement | null = null;
	let frame: HTMLIFrameElement | null = null;
	if (useWebview) {
		webview = document.createElement("electrobun-webview") as WebviewElement;
		// Web pages are untrusted: without the sandbox the page gets Electrobun's
		// internal RPC bridge and could run script in the app's own view (and so
		// read the API token). Read once at initialisation, so set before append.
		webview.setAttribute("sandbox", "");
		webview.setAttribute("src", current);
		webview.on("did-navigate", (event) => {
			const url = navigatedUrl(event.detail);
			if (url) setUrl(url);
			resolveLoaded(url ?? current);
		});
		webview.on("dom-ready", () => resolveLoaded(current));
		surface.append(webview);
	} else {
		frame = h("iframe", { src: current, referrerpolicy: "no-referrer" });
		frame.addEventListener("load", () => resolveLoaded(current));
		surface.append(frame);
	}

	const applyVisibility = () => {
		webview?.toggleHidden(!shown || overlay);
		if (shown && !overlay) webview?.syncDimensions(true);
	};
	const stopOverlay = onOverlayChange((open) => {
		overlay = open;
		applyVisibility();
	});

	const navigate = (input: string) => {
		const url = normalizeUrl(input);
		setUrl(url);
		if (webview) webview.loadURL(url);
		else if (frame) frame.src = url;
	};

	address.addEventListener("keydown", (event) => {
		if (event.key === "Enter") {
			navigate(address.value);
			address.blur();
		}
	});
	// Select the whole URL on focus; without the mouseup guard the click that
	// focused the field would immediately collapse the selection again.
	address.addEventListener("focus", () => {
		address.select();
		address.addEventListener("mouseup", (event) => event.preventDefault(), { once: true });
	});

	const el = h(
		"div.viewer.browser",
		null,
		h(
			"div.viewer-bar",
			null,
			iconButton(icons.back, "戻る", () => (webview ? webview.goBack() : history.back())),
			iconButton(icons.forward, "進む", () => (webview ? webview.goForward() : history.forward())),
			iconButton(icons.refresh, "再読み込み", () => (webview ? webview.reload() : frame && (frame.src = current))),
			address,
			iconButton(icons.external, "既定のブラウザーで開く", () => void api.openExternal(current).catch(console.error)),
		),
		surface,
	);

	const view: BrowserTab = {
		kind: "browser",
		title: titleOf(current),
		icon: icons.globe,
		key: `browser:${++counter}`,
		state: () => ({ kind: "browser", url: current }),
		el,
		engine: useWebview ? "webview" : "iframe",
		loaded,
		navigate,
		onShow() {
			shown = true;
			applyVisibility();
		},
		onHide() {
			shown = false;
			applyVisibility();
		},
		// A blank tab is waiting for an address.
		focus: () => {
			if (current === "about:blank") address.focus();
		},
		dispose() {
			// Once only: removing the native view a second time is reported as an error by Electrobun.
			if (disposed) return;
			disposed = true;
			stopOverlay();
			webview?.toggleHidden(true);
			webview?.remove();
		},
	};
	address.value = display(current);
	return view;
}
