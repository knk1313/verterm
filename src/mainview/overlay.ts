// Floating UI on top of the app: toasts, context menus, and a signal that
// native surfaces (the built-in browser) must get out of the way.

import { h, iconButton } from "./dom";
import { icons } from "./icons";

const overlayListeners = new Set<(open: boolean) => void>();
let openOverlays = 0;

/**
 * The built-in browser is a native view drawn above the page, so it would
 * cover any HTML overlay. Overlays announce themselves and browser tabs hide.
 */
export function onOverlayChange(listener: (open: boolean) => void): () => void {
	overlayListeners.add(listener);
	return () => overlayListeners.delete(listener);
}

/** Whether an overlay is up now (for a native surface created while one is showing). */
export const overlayIsOpen = () => openOverlays > 0;

/** What closes each overlay that is up, the newest last. */
const closers: (() => void)[] = [];
/** Close whatever lies over the panes (a shortcut is about to act on what is behind). */
export function closeOverlays() {
	for (const close of closers.splice(0).reverse()) close();
}
let focusHome = () => {};
/** Where the keyboard goes when an overlay closes and the place it came from cannot take it. */
export function setFocusHome(run: () => void) {
	focusHome = run;
}
/** After an overlay closed: the keyboard back to where it was; to the panes if that was nothing, or is gone. */
export function giveBack(opener: HTMLElement | null) {
	if (opener?.isConnected && opener.getClientRects().length > 0) opener.focus({ preventScroll: true });
	else if (!overlayIsOpen()) focusHome();
}

export function overlayOpened(close?: () => void) {
	if (close) closers.push(close);
	if (openOverlays++ === 0) for (const listener of overlayListeners) listener(true);
}

export function overlayClosed(close?: () => void) {
	const at = close ? closers.lastIndexOf(close) : -1;
	if (at >= 0) closers.splice(at, 1);
	openOverlays = Math.max(0, openOverlays - 1);
	if (openOverlays === 0) for (const listener of overlayListeners) listener(false);
}

// A live region is only announced if it is in the page before its content
// changes, so the host is added once, up front (the script runs after <body>).
const toastHost = document.body.appendChild(h("div.toasts", { role: "status", "aria-live": "polite" }));

/** About how long reading one character takes (Japanese, at an unhurried pace). */
const TOAST_MS_PER_CHAR = 100;
const TOAST_LONGEST_MS = 15_000;

/** How long a toast stays: long enough to read, so a long message (a path, a reason and what to do) stays longer, up to a limit. */
export function toastDuration(message: string, kind: "info" | "error"): number {
	const shortest = kind === "error" ? 6000 : 4000;
	return Math.min(TOAST_LONGEST_MS, Math.max(shortest, message.length * TOAST_MS_PER_CHAR));
}

const shownToasts: { message: string; kind: "info" | "error"; remove(): void; timer: ReturnType<typeof setTimeout> | undefined }[] = [];

export function toast(message: string, kind: "info" | "error" = "info") {
	// The same words again: one toast that stays longer, not a pile of copies.
	const same = shownToasts.find((each) => each.message === message && each.kind === kind);
	if (same) {
		clearTimeout(same.timer);
		same.timer = setTimeout(same.remove, toastDuration(message, kind));
		return;
	}
	// Errors interrupt: a screen reader reads them at once.
	const el = h(`div.toast.${kind}`, kind === "error" ? { role: "alert" } : null, message);
	const shown = {
		message,
		kind,
		remove: () => {
			el.remove();
			shownToasts.splice(shownToasts.indexOf(shown), 1);
		},
		timer: undefined as ReturnType<typeof setTimeout> | undefined,
	};
	shown.timer = setTimeout(shown.remove, toastDuration(message, kind));
	shownToasts.push(shown);
	toastHost.append(el);
}

/** Keep Tab and Shift+Tab inside `container` (a modal dialog): wrap at its ends. */
export function keepFocusIn(container: HTMLElement, event: KeyboardEvent) {
	if (event.key !== "Tab") return;
	const stops = [...container.querySelectorAll<HTMLElement>("button, input, select, textarea, [tabindex]:not([tabindex='-1'])")].filter(
		(el) => !(el as HTMLButtonElement).disabled && el.getClientRects().length > 0,
	);
	if (stops.length === 0) return;
	const first = stops[0]!;
	const last = stops[stops.length - 1]!;
	const at = document.activeElement as HTMLElement | null;
	if (!at || !container.contains(at) || (event.shiftKey ? at === first : at === last)) {
		event.preventDefault();
		(event.shiftKey ? last : first).focus();
	}
}

/** The button pressed with the pointer last, until a key is pressed. */
let clicked: Element | null = null;
window.addEventListener("mousedown", (event) => (clicked = (event.target as Element).closest?.("button") ?? null), true);
window.addEventListener("keydown", () => (clicked = null), true);

/**
 * The element that has the keyboard, to give it back later (null when nothing does). A button pressed
 * with the pointer does not count: whoever clicked it was typing in the panes, and goes on there. One
 * reached with Tab does.
 */
export function focusOwner(): HTMLElement | null {
	const at = document.activeElement;
	return at instanceof HTMLElement && at !== document.body && !(at === clicked && !overlayIsOpen()) ? at : null;
}

export interface MenuItem {
	label: string;
	/** Before the label. In a menu where only some have one, the others keep its room. */
	icon?: string;
	run(): void;
	danger?: boolean;
	/** Shown but cannot be chosen (a menu that has nothing to offer says so). */
	disabled?: boolean;
}

/**
 * Show a context menu at the pointer. "-" inserts a separator. The keyboard
 * moves into the menu (arrows, Home, End, Enter) and goes back on close.
 * With `above`, it opens over that element instead (a button in the status bar).
 */
export function contextMenu(event: MouseEvent, items: (MenuItem | "-")[], above?: HTMLElement) {
	event.preventDefault();
	const opener = focusOwner();
	const backdrop = h("div.menu-backdrop");
	const menu = h("div.menu", { role: "menu" });
	const close = () => {
		backdrop.remove();
		window.removeEventListener("keydown", onKey, true);
		overlayClosed(close);
		// The item runs after this and may move the keyboard elsewhere.
		giveBack(opener);
	};
	const onKey = (key: KeyboardEvent) => {
		if (key.key === "Escape" || key.key === "Tab") {
			key.preventDefault();
			key.stopPropagation();
			close();
			return;
		}
		const buttons = [...menu.querySelectorAll<HTMLElement>(".menu-item:not(:disabled)")];
		const at = buttons.indexOf(document.activeElement as HTMLElement);
		const next =
			key.key === "ArrowDown" ? (at + 1) % buttons.length
			: key.key === "ArrowUp" ? (at <= 0 ? buttons.length - 1 : at - 1)
			: key.key === "Home" ? 0
			: key.key === "End" ? buttons.length - 1
			: null;
		if (next === null) return;
		key.preventDefault();
		key.stopPropagation();
		buttons[next]?.focus();
	};
	const withIcons = items.some((item) => item !== "-" && item.icon);
	for (const item of items) {
		if (item === "-") {
			menu.append(h("div.menu-separator"));
			continue;
		}
		menu.append(
			h(
				`button.menu-item${item.danger ? ".danger" : ""}`,
				{
					role: "menuitem",
					disabled: item.disabled,
					onClick: () => {
						close();
						item.run();
					},
				},
				withIcons ? h("span.menu-icon", { html: item.icon ?? "" }) : null,
				h("span.menu-label", { title: item.label }, item.label),
			),
		);
	}
	backdrop.append(menu);
	backdrop.addEventListener("mousedown", (down) => {
		if (down.target === backdrop) close();
	});
	backdrop.addEventListener("contextmenu", (again) => {
		again.preventDefault();
		close();
	});
	document.body.append(backdrop);
	overlayOpened(close);
	window.addEventListener("keydown", onKey, true);
	// Keep the menu inside the window.
	const anchor = above?.getBoundingClientRect();
	// Before measuring: the class bounds the height of a long list.
	if (anchor) menu.classList.add("above");
	const rect = menu.getBoundingClientRect();
	const x = anchor ? anchor.right - rect.width : event.clientX;
	const y = anchor ? anchor.top - rect.height - 4 : event.clientY;
	menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - rect.width - 4))}px`;
	menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - rect.height - 4))}px`;
	menu.querySelector<HTMLElement>(".menu-item")?.focus();
}

/** Show an image over the app, as large as the window allows. A click, Escape or the button closes it. */
export function showImage(src: string, alt: string) {
	const opener = focusOwner();
	const close = () => {
		backdrop.remove();
		window.removeEventListener("keydown", onKey, true);
		overlayClosed(close);
		if (opener?.isConnected) opener.focus({ preventScroll: true });
		else giveBack(null);
	};
	const button = iconButton(icons.close, "閉じる（Esc）", () => {}, { className: "image-close" });
	const backdrop = h("div.image-backdrop", { role: "dialog", "aria-modal": "true", "aria-label": alt, onClick: close }, h("img", { src, alt }), button);
	const onKey = (event: KeyboardEvent) => {
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			close();
		} else keepFocusIn(backdrop, event);
	};
	document.body.append(backdrop);
	overlayOpened(close);
	window.addEventListener("keydown", onKey, true);
	button.focus();
}

/** A menu under the button that opens it (its right edge at the button's). */
export function menuUnder(button: HTMLElement, items: (MenuItem | "-")[]) {
	const { left, bottom } = button.getBoundingClientRect();
	contextMenu(new MouseEvent("contextmenu", { clientX: left, clientY: bottom + 4 }), items);
}

/** Put text on the clipboard. Leaves the keyboard focus where it was. Resolves to whether it worked. */
export async function copyText(text: string): Promise<boolean> {
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		// Clipboard API unavailable (no user gesture, as in a synthetic event):
		// fall back to a temporary selection, then give the focus back, or the
		// terminal (or editor) the user was in stops taking keys.
		const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		const area = document.body.appendChild(h("textarea.offscreen"));
		area.value = text;
		area.select();
		let copied = false;
		try {
			copied = document.execCommand("copy");
		} finally {
			area.remove();
			previous?.focus({ preventScroll: true });
		}
		return copied;
	}
}
