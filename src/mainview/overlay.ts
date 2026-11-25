// Floating UI on top of the app: toasts, context menus, and a signal that
// native surfaces (the built-in browser) must get out of the way.

import { h } from "./dom";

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

export function overlayOpened() {
	if (openOverlays++ === 0) for (const listener of overlayListeners) listener(true);
}

export function overlayClosed() {
	openOverlays = Math.max(0, openOverlays - 1);
	if (openOverlays === 0) for (const listener of overlayListeners) listener(false);
}

let toastHost: HTMLElement | null = null;

export function toast(message: string, kind: "info" | "error" = "info") {
	toastHost ??= document.body.appendChild(h("div.toasts"));
	const el = h(`div.toast.${kind}`, null, message);
	toastHost.append(el);
	setTimeout(() => el.remove(), kind === "error" ? 6000 : 4000);
}

export interface MenuItem {
	label: string;
	run(): void;
	danger?: boolean;
}

/** Show a context menu at the pointer. "-" inserts a separator. */
export function contextMenu(event: MouseEvent, items: (MenuItem | "-")[]) {
	event.preventDefault();
	const backdrop = h("div.menu-backdrop");
	const menu = h("div.menu", { role: "menu" });
	const close = () => {
		backdrop.remove();
		window.removeEventListener("keydown", onKey, true);
		overlayClosed();
	};
	const onKey = (key: KeyboardEvent) => {
		if (key.key === "Escape") {
			key.stopPropagation();
			close();
		}
	};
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
					onClick: () => {
						close();
						item.run();
					},
				},
				item.label,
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
	overlayOpened();
	window.addEventListener("keydown", onKey, true);
	// Keep the menu inside the window.
	const rect = menu.getBoundingClientRect();
	menu.style.left = `${Math.max(4, Math.min(event.clientX, window.innerWidth - rect.width - 4))}px`;
	menu.style.top = `${Math.max(4, Math.min(event.clientY, window.innerHeight - rect.height - 4))}px`;
}

export async function copyText(text: string) {
	try {
		await navigator.clipboard.writeText(text);
	} catch {
		// Clipboard API unavailable: fall back to a temporary selection.
		const area = document.body.appendChild(h("textarea.offscreen"));
		area.value = text;
		area.select();
		document.execCommand("copy");
		area.remove();
	}
}
