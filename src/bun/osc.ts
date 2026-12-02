// Watches raw PTY output for the escape sequences verTerm reacts to. The bytes
// themselves are forwarded to the view untouched; this only observes.
//
//   OSC 9 ; <text>                      notification (iTerm2 style)
//   OSC 777 ; notify ; <title> ; <body> notification (rxvt / Ghostty style)
//   OSC 99 ; <meta> ; <body>            notification (kitty style, body only)
//   OSC 7 ; file://host/<path>          working directory
//   OSC 9 ; 9 ; <path>                  working directory (Windows Terminal style)
//   OSC 7777 ; verterm-prompt ; <id>    a prompt typed into Claude Code, waiting
//                                       for verTerm's answer (src/bun/direct-prompt.ts)
//   OSC 7777 ; verterm-turn ; <agent>   Claude Code took a prompt (its UserPromptSubmit hook)
//   OSC 7777 ; verterm-agent ; <agent> ; <state> [; <transcript>]
//                                       an agent's hook reporting its state
//                                       (running / waiting / done / exit; verTerm's own),
//                                       with the session transcript's path when the hook knows it

export type OscEvent =
	| { type: "notify"; title: string; body: string }
	| { type: "prompt"; id: string }
	| { type: "turn"; agent: string }
	| { type: "cwd"; path: string }
	| { type: "agent"; agent: string; state: "running" | "waiting" | "done" | "exit"; transcript?: string };

const ESC = 0x1b;
const BEL = 0x07;
const MAX_PAYLOAD = 4096;
/** The agent report's marker. */
const AGENT_MARKER = "verterm-agent";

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
		// The hook handed a prompt typed into Claude Code to verTerm (src/bun/direct-prompt.ts).
		if (kind === "verterm-prompt") return /^\d{1,10}-\d{1,12}$/.test(agent) && state === "" ? { type: "prompt", id: agent } : null;
		if (kind === "verterm-turn") return /^[\w.-]{1,24}$/.test(agent) && state === "" ? { type: "turn", agent } : null;
		if (kind !== AGENT_MARKER || !/^[\w.-]{1,24}$/.test(agent)) return null;
		if (state !== "running" && state !== "waiting" && state !== "done" && state !== "exit") return null;
		// Only a path is taken here; agent-transcript.ts decides whether to read it.
		// POSIX paths only: the hook script that sends one is not installed on Windows.
		const transcript = path.join(";");
		return transcript.startsWith("/") ? { type: "agent", agent, state, transcript } : { type: "agent", agent, state };
	}
	if (code === "99") {
		const body = rest.slice(rest.indexOf(";") + 1);
		return body ? { type: "notify", title: "", body } : null;
	}
	return null;
}

/** Incremental scanner: sequences may be split across chunks. */
export class OscScanner {
	private state: "text" | "esc" | "osc" | "osc-esc" = "text";
	private payload: number[] = [];
	private decoder = new TextDecoder();

	feed(chunk: Uint8Array): OscEvent[] {
		const events: OscEvent[] = [];
		for (const byte of chunk) {
			switch (this.state) {
				case "text":
					if (byte === ESC) this.state = "esc";
					break;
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
		const event = interpret(this.decoder.decode(new Uint8Array(this.payload)));
		if (event) events.push(event);
		this.state = "text";
	}
}
