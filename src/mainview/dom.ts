/** An element the page (index.html) is known to contain. */
export const $ = (id: string) => document.getElementById(id) as HTMLElement;

type Child = Node | string | null | undefined | false;

/** Tiny hyperscript helper: h("div.tab.active", { title: "x" }, "text", child) */
export function h<K extends keyof HTMLElementTagNameMap>(
	spec: K | `${K}.${string}`,
	props: Record<string, unknown> | null = null,
	...children: Child[]
): HTMLElementTagNameMap[K] {
	const [tag, ...classes] = spec.split(".");
	const el = document.createElement(tag as K);
	if (classes.length) el.className = classes.join(" ");
	if (props) {
		for (const [key, value] of Object.entries(props)) {
			if (value === undefined || value === null || value === false) continue;
			if (key.startsWith("on") && typeof value === "function") {
				el.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
			} else if (key === "html") {
				el.innerHTML = String(value);
			} else {
				el.setAttribute(key, value === true ? "" : String(value));
			}
		}
	}
	for (const child of children) {
		if (child === null || child === undefined || child === false) continue;
		el.append(child);
	}
	return el;
}

/**
 * The content of a .banner: the message (it wraps) and its actions (.link buttons, never wrapped).
 * The editor, the TeX build and the resume bar all show their notices with this.
 */
export function bannerParts(message: Child, actions: [string, () => void][] = []): HTMLElement[] {
	return [h("span", null, message), ...actions.map(([label, run]) => h("button.link", { type: "button", onClick: run }, label))];
}

/**
 * The app's one icon button: a 24px square (see .icon-btn) with the icon as
 * its only content. `className` adds a variant (.tab-close is smaller); `attrs`
 * passes anything else, such as aria-label or data-focus-key.
 */
export function iconButton(
	icon: string,
	title: string,
	onClick: (event: MouseEvent) => void,
	options: { className?: string; attrs?: Record<string, unknown> } = {},
): HTMLButtonElement {
	const button = h("button.icon-btn", { title, html: icon, onClick, ...options.attrs });
	if (options.className) button.classList.add(...options.className.split(" "));
	return button;
}
