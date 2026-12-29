// Built-in browser tab.
//
// Inside Electrobun the page is an <electrobun-webview>: a real, separate
// native webview positioned over this element, so any site works. Because it
// is drawn above the HTML, it has to be hidden explicitly whenever its tab is
// not in front or an overlay (menu, quick open) is showing.
//
// Outside Electrobun (the custom element is missing) it falls back to an
// <iframe>, which cannot show sites that forbid framing.
//
// A new tab shows a start page drawn in HTML (clock, search box, shortcut
// cards from the settings). The native view is only created on the first real
// navigation, so a blank native page never covers the app.

import { api } from "../api";
import { h, iconButton } from "../dom";
import { icons } from "../icons";
import type { TabView } from "../layout";
import { onOverlayChange, overlayIsOpen } from "../overlay";
import type { ViewerContext } from "./shared";

interface WebviewElement extends HTMLElement {
	/** null until Electrobun has created the native view; until then toggleHidden does nothing. */
	readonly webviewId: number | null;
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

/** "localhost:3000" -> "http://localhost:3000", "example.com" -> "https://example.com". Exported for the smoke test. */
export function normalizeUrl(input: string): string {
	const text = input.trim();
	if (!text || /^about:/i.test(text)) return "about:blank";
	if (/^https?:\/\//i.test(text)) return text;
	// Other schemes (file:, custom app links) are not for this browser, also
	// not when they come from a saved session.
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text) || /^(file|javascript|data|blob|vbscript):/i.test(text)) return "about:blank";
	if (/^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(text)) return `http://${text}`;
	// The whole first part is a host name: "next.js の使い方" has a dot too, and is a search.
	if (/^[^\s/]+\.[^\s/]+(\/|$)/.test(text)) return `https://${text}`;
	return `https://www.google.com/search?q=${encodeURIComponent(text)}`;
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
	const address = h("input.field.address", { type: "text", spellcheck: "false", placeholder: "URL または検索語" });
	const surface = h("div.browser-surface");
	const useWebview = customElements.get("electrobun-webview") !== undefined;
	let current = normalizeUrl(initialUrl);
	let shown = false;
	let disposed = false;
	let overlay = overlayIsOpen();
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
	const createPage = (url: string) => {
		if (useWebview) {
			webview = document.createElement("electrobun-webview") as WebviewElement;
			// Web pages are untrusted: without the sandbox the page gets Electrobun's
			// internal RPC bridge and could run script in the app's own view (and so
			// read the API token). Read once at initialisation, so set before append.
			webview.setAttribute("sandbox", "");
			webview.setAttribute("src", url);
			webview.on("did-navigate", (event) => {
				const navigated = navigatedUrl(event.detail);
				if (navigated) setUrl(navigated);
				// The page may move on by itself while the start page is up (the back
				// button after returning to a new tab): show it again.
				applyVisibility();
				resolveLoaded(navigated ?? current);
			});
			webview.on("dom-ready", () => resolveLoaded(current));
			surface.append(webview);
			applyVisibility();
		} else {
			frame = h("iframe", { src: url, referrerpolicy: "no-referrer" });
			frame.addEventListener("load", () => resolveLoaded(current));
			surface.append(frame);
		}
	};

	const start = h("div.browser-start");
	const onStart = () => current === "about:blank";

	let waiting = 0;
	const applyVisibility = () => {
		start.hidden = !onStart();
		if (frame) frame.hidden = onStart();
		if (!webview) return;
		const hidden = !shown || overlay || onStart();
		// Electrobun ignores toggleHidden until the native view exists; without
		// this a tab hidden (or settings opened) during start-up would leave the
		// page drawn over the app, taking every click and scroll.
		if (webview.webviewId === null) {
			cancelAnimationFrame(waiting);
			if (!disposed) waiting = requestAnimationFrame(applyVisibility);
			return;
		}
		webview.toggleHidden(hidden);
		if (!hidden) webview.syncDimensions(true);
	};
	const stopOverlay = onOverlayChange((open) => {
		overlay = open;
		applyVisibility();
	});

	let clock = 0;
	const drawStart = () => {
		const now = new Date();
		const time = h("div.browser-start-time", null, now.toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" }));
		const date = h("div.browser-start-date", null, now.toLocaleDateString("ja-JP", { month: "long", day: "numeric", weekday: "long" }));
		const search = h("input.browser-start-search", { type: "text", spellcheck: "false", placeholder: "Google で検索、または URL を入力", "aria-label": "検索または URL" });
		search.addEventListener("keydown", (event) => {
			// The Enter that commits a Japanese conversion is not a search.
			if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229 && search.value.trim()) navigate(search.value);
		});
		const shortcuts = (ctx.boot.config.browser.shortcuts).filter((item) => item.trim()).slice(0, 3);
		const cards = shortcuts.map((item) => {
			const url = normalizeUrl(item);
			return h(
				"button.browser-start-card",
				{ type: "button", title: url, onClick: () => navigate(url) },
				h("span.browser-start-card-icon", { html: icons.globe }),
				h("span.browser-start-card-title", null, titleOf(url)),
				// The address under the name only when it says more (a path, a port the name hides).
				url.replace(/^https?:\/\//, "").replace(/\/$/, "") !== titleOf(url) ? h("span.browser-start-card-url", null, url.replace(/^https?:\/\//, "")) : null,
			);
		});
		start.replaceChildren(
			h("div.browser-start-head", null, time, date),
			h("div.browser-start-box", null, h("span.browser-start-search-icon", { html: icons.search }), search),
			cards.length ? h("div.browser-start-cards", null, ...cards) : h("p.browser-start-hint", null, "設定の「ブラウザー」でショートカットを3つまで置けます"),
		);
		return search;
	};
	const refreshClock = () => {
		const time = start.querySelector(".browser-start-time");
		if (time) time.textContent = new Date().toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });
	};
	surface.append(start);
	if (!onStart()) createPage(current);

	const navigate = (input: string) => {
		const url = normalizeUrl(input);
		setUrl(url);
		if (url === "about:blank") drawStart();
		else if (webview) webview.loadURL(url);
		else if (frame) frame.src = url;
		else createPage(url);
		applyVisibility();
	};

	address.addEventListener("keydown", (event) => {
		if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229) {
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
			iconButton(icons.forward, "進む", () => (webview ? webview.goForward() : history.forward()), { className: "bar-extra" }),
			// On the start page this redraws it: reloading would bring back the hidden page.
			iconButton(icons.refresh, "再読み込み", () => (onStart() ? drawStart() : webview ? webview.reload() : frame && (frame.src = current))),
			address,
			iconButton(icons.external, "既定のブラウザーで開く", () => void api.openExternal(current).catch(console.error), { className: "bar-extra" }),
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
			// Redrawn for shortcuts changed in the settings, but not over text typed
			// into the search box; otherwise only the clock moves on.
			if (onStart() && !start.querySelector<HTMLInputElement>(".browser-start-search")?.value) drawStart();
			else refreshClock();
			clearInterval(clock);
			clock = window.setInterval(refreshClock, 10_000);
			applyVisibility();
		},
		onHide() {
			shown = false;
			clearInterval(clock);
			applyVisibility();
		},
		// A blank tab is waiting for an address: the start page's search box.
		focus: () => {
			if (onStart()) start.querySelector<HTMLInputElement>(".browser-start-search")?.focus();
		},
		dispose() {
			// Once only: removing the native view a second time is reported as an error by Electrobun.
			if (disposed) return;
			disposed = true;
			stopOverlay();
			clearInterval(clock);
			cancelAnimationFrame(waiting);
			webview?.toggleHidden(true);
			webview?.remove();
		},
	};
	address.value = display(current);
	drawStart();
	applyVisibility();
	return view;
}
