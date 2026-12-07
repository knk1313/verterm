// The page's heartbeat (src/mainview/watchdog.ts -> src/bun/watchdog.ts).

export interface PageBeat {
	/** Date.now() in the page. */
	at: number;
	/** document.visibilityState === "visible": a hidden page's timers are slowed, so its silence means nothing. */
	visible: boolean;
	/** document.hasFocus(): the window has the keyboard. */
	focused: boolean;
	/** What is in front: the kind of the focused pane's tab ("terminal", "markdown", ...). */
	front: string;
	/** The last keys pressed, oldest first: the kind of key only ("Cmd+P", "Enter", "文字"), and where it went. */
	keys: { at: number; key: string; target: string }[];
}

/** A beat as the server takes it: anything else in it is dropped, and the strings are kept short. */
export function readBeat(value: unknown): PageBeat | null {
	if (!value || typeof value !== "object") return null;
	const beat = value as Record<string, unknown>;
	if (typeof beat.at !== "number" || typeof beat.visible !== "boolean" || typeof beat.focused !== "boolean") return null;
	const short = (text: unknown) => String(text ?? "").slice(0, 60);
	const keys = Array.isArray(beat.keys) ? beat.keys.slice(-20) : [];
	return {
		at: beat.at,
		visible: beat.visible,
		focused: beat.focused,
		front: short(beat.front),
		keys: keys.flatMap((key) =>
			key && typeof key === "object" && typeof (key as { at?: unknown }).at === "number"
				? [{ at: (key as { at: number }).at, key: short((key as { key?: unknown }).key), target: short((key as { target?: unknown }).target) }]
				: [],
		),
	};
}
