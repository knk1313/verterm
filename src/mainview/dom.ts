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

/**
 * The app's one button with words: a bordered one, or (`primary`) the one filled in the accent, for
 * the action a panel is there for. `className` only adds a place or a name (.copy-code sits in a corner).
 */
export function textButton(
	label: string,
	onClick: ((event: MouseEvent) => void) | null,
	options: { primary?: boolean; className?: string; attrs?: Record<string, unknown> } = {},
): HTMLButtonElement {
	const button = h("button.btn", { type: "button", ...(onClick ? { onClick } : {}), ...options.attrs }, label);
	if (options.primary) button.classList.add("primary");
	if (options.className) button.classList.add(...options.className.split(" "));
	return button;
}

/** What a badge's colour says: nothing in particular, something at work, something waiting for the person. */
export type BadgeTone = "neutral" | "active" | "waiting";

/** The app's one badge: a few words or a count on a rounded tint. Empty, it draws nothing but keeps its place. */
export function badge(text: string, tone: BadgeTone = "neutral", className = "", attrs: Record<string, unknown> | null = null, ...more: (Node | string)[]): HTMLSpanElement {
	const el = h("span.badge", attrs, text, ...more);
	el.classList.add(tone);
	if (className) el.classList.add(...className.split(" "));
	return el;
}

/** The buttons of a segmented control: one of a few values, side by side in one frame (see .segmented). */
export function segments<Value extends string>(options: readonly { value: Value; label: string }[], chosen: Value | null, pick: (value: Value) => void, attrs: (value: Value, index: number) => Record<string, unknown>): HTMLButtonElement[] {
	return options.map(({ value, label }, index) => h(`button.segment${value === chosen ? ".active" : ""}`, { type: "button", "data-value": value, onClick: () => pick(value), ...attrs(value, index) }, label));
}

/** Where the pointer's button is held down now (a real press, not a made-up event). */
let pressed: Element | null = null;
window.addEventListener("mousedown", (event) => event.isTrusted && (pressed = event.target as Element), true);
for (const end of ["mouseup", "blur"]) window.addEventListener(end, () => (pressed = null), true);
// Released outside the window, where its mouseup never arrives.
window.addEventListener("mousemove", (event) => (event.buttons & 1) === 0 && (pressed = null), true);

/**
 * Whether something in `list` is being pressed. If so, `redraw` runs once it is let go: an item replaced
 * between the press and the release of a click never gets the click.
 */
export function pressedIn(list: HTMLElement, redraw: () => void): boolean {
	if (!pressed || !list.contains(pressed)) return false;
	if (!waitingForRelease.has(list)) {
		waitingForRelease.add(list);
		const wait = () => {
			if (pressed) return void setTimeout(wait, 30);
			waitingForRelease.delete(list);
			redraw();
		};
		setTimeout(wait, 30);
	}
	return true;
}
const waitingForRelease = new WeakSet<HTMLElement>();

/** Clicking the buttons of a search bar leaves the keyboard in its box (WebKit would take it from there and give it to nothing). */
export function keepKeyboard(bar: HTMLElement) {
	bar.addEventListener("mousedown", (event) => {
		if ((event.target as HTMLElement).closest("button")) event.preventDefault();
	});
}

/** A small button that stays pressed ("Aa" and ".*" beside a search box). `set` shows a state that came from elsewhere. */
export function toggleButton(label: string, title: string, on: boolean, onChange: (on: boolean) => void): { el: HTMLButtonElement; set(on: boolean): void } {
	const el = h("button.toggle", { type: "button", title }, label);
	const set = (value: boolean) => {
		on = value;
		el.classList.toggle("on", on);
		el.setAttribute("aria-pressed", String(on));
	};
	el.addEventListener("click", () => {
		set(!on);
		onChange(on);
	});
	set(on);
	return { el, set };
}
