// Agent notifications, cmux-style: a terminal asks for attention (OSC 9 / 777
// / 99, or a bell), its tab and pane light up, the workspace row shows the
// message, and Cmd+Shift+U jumps to the newest unread one.

import { api } from "./api";
import { h } from "./dom";
import { icons } from "./icons";
import type { TabView } from "./layout";
import { overlayClosed, overlayOpened } from "./overlay";

export interface Notice {
	id: number;
	/** Opaque owner (the workspace) used to group and jump. */
	owner: object;
	view: TabView;
	title: string;
	body: string;
	at: number;
	read: boolean;
}

export interface NotificationHost {
	/** True if the user is currently looking at this view. */
	isVisible(owner: object, view: TabView): boolean;
	/** Bring the view to the front. */
	reveal(owner: object, view: TabView): void;
	ownerName(owner: object): string;
	onChange(): void;
}

const MAX_NOTICES = 200;

export class NotificationCenter {
	readonly notices: Notice[] = [];
	private nextId = 1;
	private panel: HTMLElement | null = null;

	constructor(private host: NotificationHost) {}

	get unreadCount(): number {
		return this.notices.filter((notice) => !notice.read).length;
	}

	/** Newest unread notice of an owner (for the sidebar row). */
	latestUnread(owner: object): Notice | null {
		return this.notices.findLast((notice) => notice.owner === owner && !notice.read) ?? null;
	}

	/** Record a notification. Returns false if the user is already looking at the source. */
	add(owner: object, view: TabView, title: string, body: string): boolean {
		const seen = this.host.isVisible(owner, view) && document.hasFocus();
		this.notices.push({ id: this.nextId++, owner, view, title, body, at: Date.now(), read: seen });
		if (this.notices.length > MAX_NOTICES) this.notices.shift();
		if (!seen) {
			// OS notification: the app may be in the background.
			const heading = title || `${this.host.ownerName(owner)} — ${view.title}`;
			api.notify(heading, body).catch(() => {});
		}
		this.changed();
		return !seen;
	}

	/** Mark everything from this view as read (the user looked at it). */
	markRead(view: TabView) {
		let any = false;
		for (const notice of this.notices) {
			if (notice.view === view && !notice.read) {
				notice.read = true;
				any = true;
			}
		}
		if (any) this.changed();
	}

	/** Drop notices whose tab or workspace is gone. */
	forget(match: (notice: Notice) => boolean) {
		for (let index = this.notices.length - 1; index >= 0; index--) {
			if (match(this.notices[index]!)) this.notices.splice(index, 1);
		}
		this.changed();
	}

	/** Jump to the newest unread notification. Returns false if there is none. */
	jumpToUnread(): boolean {
		const notice = this.notices.findLast((candidate) => !candidate.read);
		if (!notice) return false;
		this.open(notice);
		return true;
	}

	togglePanel() {
		if (this.panel) this.closePanel();
		else this.openPanel();
	}

	private open(notice: Notice) {
		this.closePanel();
		this.host.reveal(notice.owner, notice.view);
		this.markRead(notice.view);
	}

	private changed() {
		if (this.panel) this.renderPanel();
		this.host.onChange();
	}

	private openPanel() {
		const backdrop = h("div.panel-backdrop");
		backdrop.addEventListener("mousedown", (event) => {
			if (event.target === backdrop) this.closePanel();
		});
		this.panel = backdrop;
		document.body.append(backdrop);
		overlayOpened();
		window.addEventListener("keydown", this.onKey, true);
		this.renderPanel();
	}

	private closePanel() {
		if (!this.panel) return;
		this.panel.remove();
		this.panel = null;
		overlayClosed();
		window.removeEventListener("keydown", this.onKey, true);
	}

	private onKey = (event: KeyboardEvent) => {
		if (event.key === "Escape") {
			event.stopPropagation();
			this.closePanel();
		}
	};

	private renderPanel() {
		if (!this.panel) return;
		const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
		const rows = [...this.notices].reverse().map((notice) => {
			const row = h(
				`button.notice${notice.read ? "" : ".unread"}`,
				null,
				h("span.notice-dot"),
				h(
					"span.notice-text",
					null,
					h("span.notice-title", null, notice.title || `${this.host.ownerName(notice.owner)} — ${notice.view.title}`),
					h("span.notice-body", null, notice.body),
				),
				h("span.notice-time", null, time.format(notice.at)),
			);
			row.addEventListener("click", () => this.open(notice));
			return row;
		});
		const clear = h(
			"button.link",
			{
				onClick: () => {
					this.notices.length = 0;
					this.changed();
				},
			},
			"すべて消去",
		);
		this.panel.replaceChildren(
			h(
				"div.panel",
				null,
				h("header.panel-head", null, h("span.panel-icon", { html: icons.bell }), "通知", h("span.spacer"), clear),
				rows.length > 0 ? h("div.panel-list", null, ...rows) : h("div.panel-empty", null, "通知はありません"),
			),
		);
	}
}
