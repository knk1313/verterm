// Watches raw PTY output for the escape sequences verTerm reacts to. The bytes
// themselves are forwarded to the view untouched; this only observes.
//
//   OSC 9 ; <text>                      notification (iTerm2 style)
//   OSC 777 ; notify ; <title> ; <body> notification (rxvt / Ghostty style)
//   OSC 99 ; <meta> ; <text>            notification (kitty style: title and body may come
//                                       in chunks of one id, see kittyChunk)
//   OSC 7 ; file://host/<path>          working directory
//   OSC 9 ; 9 ; <path>                  working directory (Windows Terminal style)
//   OSC 7777 ; verterm-agent ; <agent> ; <state> [; <transcript>]
//                                       an agent's hook reporting its state
//                                       (start / running / waiting / done / exit; verTerm's own),
//                                       with the session transcript's path when the hook knows it
//   OSC 7777 ; verterm-session ; <agent> ; <id>
//                                       the agent's session id, from the same hook (to resume it
//                                       after a restart; see session.resumeAgents)

import { AGENT_SESSION_ID } from "../shared/config";

export type OscEvent =
	| { type: "notify"; title: string; body: string }
	| { type: "cwd"; path: string }
	| { type: "agent"; agent: string; state: "start" | "running" | "waiting" | "done" | "exit"; transcript?: string }
	| { type: "session"; agent: string; id: string };

const ESC = 0x1b;
const BEL = 0x07;
const MAX_PAYLOAD = 4096;
/** The agent report's marker. */
const AGENT_MARKER = "verterm-agent";
/** The agent session report's marker. */
const SESSION_MARKER = "verterm-session";


function interpret(payload: string): OscEvent | null {
	const separator = payload.indexOf(";");
	if (separator < 0) return null;
	const code = payload.slice(0, separator);
	const rest = payload.slice(separator + 1);

	if (code === "7") {
		try {
			let path = decodeURIComponent(new URL(rest).pathname);
			if (/^\/[A-Za-z]:/.test(path)) path = path.slice(1); // file:///C:/x -> C:/x
			return { type: "cwd", path };
		} catch {
			return null;
		}
	}
	if (code === "9") {
		if (rest.startsWith("9;")) return { type: "cwd", path: rest.slice(2).replace(/^"|"$/g, "") };
		// "9;4;..." is ConEmu's progress bar, other "9;<n>;" forms are not messages either.
		if (/^\d+;/.test(rest)) return null;
		return rest ? { type: "notify", title: "", body: rest } : null;
	}
	if (code === "777") {
		const [kind, title = "", ...body] = rest.split(";");
		return kind === "notify" ? { type: "notify", title, body: body.join(";") } : null;
	}
	if (code === "7777") {
		const [kind, agent = "", state = "", ...path] = rest.split(";");
		if (!/^[\w.-]{1,24}$/.test(agent)) return null;
		if (kind === SESSION_MARKER) return path.length === 0 && AGENT_SESSION_ID.test(state) ? { type: "session", agent, id: state } : null;
		if (kind !== AGENT_MARKER) return null;
		if (state !== "start" && state !== "running" && state !== "waiting" && state !== "done" && state !== "exit") return null;
		// Only a path is taken here; agent-transcript.ts decides whether to read it.
		// POSIX paths only: the hook script that sends one is not installed on Windows.
		const transcript = path.join(";");
		return transcript.startsWith("/") ? { type: "agent", agent, state, transcript } : { type: "agent", agent, state };
	}
	return null;
}

/** One OSC 99 sequence: a piece of the notification `id`, the last one unless `more`. */
interface KittyChunk {
	id: string;
	more: boolean;
	/** What the text is: shown (title, body), not shown (icon, buttons, close: they may still end a notice), or a query. */
	part: "title" | "body" | "other" | "query";
	/** The text as sent, or (`e=1`) its bytes: a character may be split between two chunks. */
	text: string | Uint8Array;
}

/** A kitty notification being gathered. Bytes are turned into text one stream per part, so a split character joins up. */
interface KittyNotice {
	title: string;
	body: string;
	decoders: Record<"title" | "body", TextDecoder>;
}

/**
 * kitty's notification protocol: `99 ; i=<id>:d=0:p=body:e=1 ; <text>`. `d=0`
 * says more chunks of the same id follow; `p` is what the text is (title by
 * default); `e=1` means it is base64.
 */
function kittyChunk(rest: string): KittyChunk | null {
	const separator = rest.indexOf(";");
	const meta = new Map<string, string>();
	for (const pair of (separator < 0 ? "" : rest.slice(0, separator)).split(":")) {
		const at = pair.indexOf("=");
		if (at > 0) meta.set(pair.slice(0, at), pair.slice(at + 1));
	}
	let text: string | Uint8Array = rest.slice(separator + 1);
	if (meta.get("e") === "1") {
		try {
			text = Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
		} catch {
			return null;
		}
	}
	const part = meta.get("p") ?? "title";
	return { id: meta.get("i") ?? "", more: meta.get("d") === "0", part: part === "title" || part === "body" ? part : part === "?" || part === "alive" ? "query" : "other", text };
}

/** At most this many kitty notifications may be half-sent at once (a program that never finishes one). */
const MAX_KITTY_PENDING = 16;
/** ...and each gathers at most this much text: a notice is a line or two, not a stream. */
const MAX_KITTY_TEXT = 4096;

/** Incremental scanner: sequences may be split across chunks. */
export class OscScanner {
	private state: "text" | "esc" | "osc" | "osc-esc" = "text";
	private payload: number[] = [];
	private decoder = new TextDecoder();
	/** kitty notifications whose last chunk has not come yet, by id. */
	private kitty = new Map<string, KittyNotice>();

	feed(chunk: Uint8Array): OscEvent[] {
		const events: OscEvent[] = [];
		for (let index = 0; index < chunk.length; index++) {
			if (this.state === "text") {
				// Nearly all output is plain text: jump to the next ESC rather than look at every byte
				// (this runs on the main process for all that every terminal prints).
				index = chunk.indexOf(ESC, index);
				if (index < 0) break;
				this.state = "esc";
				continue;
			}
			const byte = chunk[index]!;
			switch (this.state) {
				case "esc":
					if (byte === 0x5d /* ] */) {
						this.state = "osc";
						this.payload = [];
					} else {
						this.state = byte === ESC ? "esc" : "text";
					}
					break;
				case "osc":
					if (byte === BEL) this.finish(events);
					else if (byte === ESC) this.state = "osc-esc";
					else if (this.payload.length < MAX_PAYLOAD) this.payload.push(byte);
					else this.state = "text"; // oversized: not something we handle
					break;
				case "osc-esc":
					// ESC \ terminates; anything else aborts the sequence.
					if (byte === 0x5c) this.finish(events);
					else this.state = byte === ESC ? "esc" : "text";
					break;
			}
		}
		return events;
	}

	private finish(events: OscEvent[]) {
		const payload = this.decoder.decode(new Uint8Array(this.payload));
		const event = payload.startsWith("99;") ? this.kittyNotice(payload.slice(3)) : interpret(payload);
		if (event) events.push(event);
		this.state = "text";
	}

	/** Gather a kitty notification's chunks; the whole of it once the last one is in. */
	private kittyNotice(rest: string): OscEvent | null {
		const chunk = kittyChunk(rest);
		// A query ("p=?", "p=alive") neither adds to a notice nor ends one.
		if (!chunk || chunk.part === "query") return null;
		const notice = this.kitty.get(chunk.id) ?? { title: "", body: "", decoders: { title: new TextDecoder(), body: new TextDecoder() } };
		// Icons and buttons are not shown, but their last chunk ends the notice like any other.
		if (chunk.part !== "other") {
			const text = typeof chunk.text === "string" ? chunk.text : notice.decoders[chunk.part].decode(chunk.text, { stream: true });
			notice[chunk.part] = (notice[chunk.part] + text).slice(0, MAX_KITTY_TEXT);
		}
		this.kitty.delete(chunk.id);
		if (chunk.more) {
			if (this.kitty.size >= MAX_KITTY_PENDING) this.kitty.delete(this.kitty.keys().next().value!);
			this.kitty.set(chunk.id, notice);
			return null;
		}
		// The end of a character left waiting (it never came): shown as U+FFFD, as the decoder does.
		for (const part of ["title", "body"] as const) notice[part] = (notice[part] + notice.decoders[part].decode()).slice(0, MAX_KITTY_TEXT);
		// A title alone reads as the message, as a plain OSC 9 does.
		if (!notice.body) return notice.title ? { type: "notify", title: "", body: notice.title } : null;
		return { type: "notify", title: notice.title, body: notice.body };
	}
}
