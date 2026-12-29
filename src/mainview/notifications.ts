// Agent notifications, cmux-style: a terminal asks for attention (OSC 9 / 777
// / 99, or a bell), its tab and pane light up, the workspace row shows the
// message, and Cmd+Shift+U jumps to the newest unread one.

import { api } from "./api";
import { h } from "./dom";
import { icons } from "./icons";
import type { TabView } from "./layout";
import { closeOverlays, focusOwner, giveBack, keepFocusIn, overlayClosed, overlayOpened } from "./overlay";

/** `Owner` is the workspace; a type parameter so this file need not import workspaces.ts. */
export interface Notice<Owner extends object> {
	id: number;
	/** The owner (the workspace) used to group and jump. */
	owner: Owner;
	view: TabView;
	title: string;
	body: string;
	at: number;
	read: boolean;
}

export interface NotificationHost<Owner extends object> {
	/** True if the user is currently looking at this view. */
	isVisible(owner: Owner, view: TabView): boolean;
	/** Bring the view to the front. */
	reveal(owner: Owner, view: TabView): void;
	ownerName(owner: Owner): string;
	onChange(): void;
}

const MAX_NOTICES = 200;

export class NotificationCenter<Owner extends object> {
	readonly notices: Notice<Owner>[] = [];
	private nextId = 1;
	private panel: HTMLElement | null = null;
	/** Where the keyboard was before the panel opened. */
	private opener: HTMLElement | null = null;

	constructor(private host: NotificationHost<Owner>) {}

	get unreadCount(): number {
		return this.notices.filter((notice) => !notice.read).length;
	}

	/** Newest unread notice of an owner (for the sidebar row). */
	latestUnread(owner: Owner): Notice<Owner> | null {
		return this.notices.findLast((notice) => notice.owner === owner && !notice.read) ?? null;
	}

	/** Newest unread notice among these views (for the row of the group that holds them). */
	latestUnreadIn(views: ReadonlySet<TabView>): Notice<Owner> | null {
		return this.notices.findLast((notice) => views.has(notice.view) && !notice.read) ?? null;
	}

	/** Record a notification. Returns false if the user is already looking at the source. */
	add(owner: Owner, view: TabView, title: string, body: string): boolean {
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
	forget(match: (notice: Notice<Owner>) => boolean) {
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

	private open(notice: Notice<Owner>) {
		this.closePanel();
		this.host.reveal(notice.owner, notice.view);
		this.markRead(notice.view);
	}

	private changed() {
		if (this.panel) this.renderPanel();
		this.host.onChange();
	}

	private openPanel() {
		closeOverlays();
		this.opener = focusOwner();
		const backdrop = h("div.panel-backdrop");
		backdrop.addEventListener("mousedown", (event) => {
			if (event.target === backdrop) this.closePanel();
		});
		this.panel = backdrop;
		document.body.append(backdrop);
		overlayOpened(this.close);
		window.addEventListener("keydown", this.onKey, true);
		this.renderPanel();
		// Take the keyboard, or typing would still go to the terminal behind.
		this.panel.querySelector<HTMLElement>(".notice, .panel-head button")?.focus();
	}

	private close = () => this.closePanel();

	private closePanel() {
		if (!this.panel) return;
		this.panel.remove();
		this.panel = null;
		overlayClosed(this.close);
		window.removeEventListener("keydown", this.onKey, true);
		// Opening a notice reveals its tab afterwards, which takes the keyboard from here.
		giveBack(this.opener);
		this.opener = null;
	}

	private onKey = (event: KeyboardEvent) => {
		if (event.key === "Escape") {
			event.stopPropagation();
			this.closePanel();
		} else if (this.panel) {
			keepFocusIn(this.panel, event);
			if (event.key === "ArrowDown" || event.key === "ArrowUp") {
				const rows = [...this.panel.querySelectorAll<HTMLElement>(".notice")];
				const at = rows.indexOf(document.activeElement as HTMLElement);
				if (at < 0) return;
				event.preventDefault();
				rows[Math.max(0, Math.min(rows.length - 1, at + (event.key === "ArrowDown" ? 1 : -1)))]!.focus();
			}
		}
	};

	private renderPanel() {
		if (!this.panel) return;
		// Redrawn whenever a notice comes or goes: keep the keyboard on the same one.
		const active = document.activeElement as HTMLElement | null;
		const focusedId = active && this.panel.contains(active) ? (active.dataset.notice ?? "clear") : null;
		const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
		const rows = [...this.notices].reverse().map((notice) => {
			const row = h(
				`button.notice${notice.read ? "" : ".unread"}`,
				{ "data-notice": notice.id },
				// Unread is otherwise only the dot's colour.
				h("span.notice-dot", notice.read ? null : { role: "img", title: "未読", "aria-label": "未読" }),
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
		const scrolled = this.panel.querySelector(".panel-list")?.scrollTop ?? 0;
		this.panel.replaceChildren(
			h(
				"div.panel",
				{ role: "dialog", "aria-modal": "true", "aria-label": "通知" },
				h("header.panel-head", null, h("span.panel-icon", { html: icons.bell }), h("span.panel-title", null, "通知"), h("span.spacer"), clear),
				rows.length > 0 ? h("div.panel-list", null, ...rows) : h("div.panel-empty", null, "通知はありません"),
			),
		);
		if (focusedId === null) return;
		const again = focusedId === "clear" ? null : this.panel.querySelector<HTMLElement>(`[data-notice="${focusedId}"]`);
		(again ?? this.panel.querySelector<HTMLElement>(".notice, .panel-head button"))?.focus({ preventScroll: true });
		const list = this.panel.querySelector(".panel-list");
		if (list) list.scrollTop = scrolled;
	}
}
