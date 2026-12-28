// Notes on the lines of a diff, sent back to the agent that wrote it. They live in
// memory only, with the tab, and are kept by side + line + text so that they
// survive the diff being drawn again.

import { h, iconButton, textButton } from "../dom";
import { icons } from "../icons";
import { composing } from "../ime";
import { toast } from "../overlay";

interface Note {
	/** "old" for a removed line (numbered as before the change), "new" otherwise. */
	side: "old" | "new";
	line: number;
	/** The line itself, without its +/- mark. */
	text: string;
	note: string;
}

/** A quoted line is cut here: a minified file has lines of megabytes. */
const MAX_QUOTE = 300;

const NOTABLE = ".diff-row.add, .diff-row.del, .diff-row.ctx";

function anchorOf(row: Element): Omit<Note, "note"> {
	const side = row.classList.contains("del") ? "old" : "new";
	return { side, line: Number(row.children[side === "old" ? 0 : 1]!.textContent), text: row.children[2]!.textContent!.slice(1) };
}

/** The message for the agent. Paths and lines come from the repository: control characters are dropped (see sanitizePaste). */
function message(path: string, commit: string | undefined, notes: Note[]): string {
	const file = path.replace(/[\x00-\x1f\x7f-\x9f]/g, "");
	const head = commit ? `コミット ${commit} の差分を見て気づいた点です。対応してください。` : "差分を見て気づいた点です。対応してください。";
	const items = [...notes]
		.sort((a, b) => a.line - b.line)
		.map((note) => {
			const quote = note.text.replace(/[\x00-\x08\x0a-\x1f\x7f-\x9f]/g, "").slice(0, MAX_QUOTE);
			const said = note.note.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
			return `${file}:${note.line}${note.side === "old" ? "（削除された行）" : ""}\n> ${quote}\n${said}`;
		});
	return [head, ...items].join("\n\n");
}

export interface DiffNotesOptions {
	path: string;
	/** Short hash, for the diff of a commit. */
	commit?: string;
	/** The scroll box the diff is drawn in. */
	body: HTMLElement;
	/** The box for writing a note was closed: draw what arrived meanwhile and place the notes. */
	closed(): void;
	/** Hand the text to an agent; `sent` is called only once it has it. */
	deliver(text: string, at: HTMLElement, sent: () => void): void;
}

export function createDiffNotes(options: DiffNotesOptions) {
	const { body } = options;
	let notes: Note[] = [];
	/** The open box, if any: at most one, and the diff is not redrawn under it. */
	let editor: { el: HTMLElement; input: HTMLTextAreaElement; before: string; discard(): void } | null = null;

	const count = h("span.diff-note-count", { role: "status" });
	const send = textButton("", () => sendAll(), { className: "diff-send", attrs: { title: "メモをまとめて、エージェントのターミナルに入れます" } });
	// A narrow pane keeps the icon and the count.
	send.append(h("span.diff-send-icon", { html: icons.arrowUp }), h("span.diff-send-label", null, "エージェントに送る"), count);
	const update = () => {
		count.textContent = String(notes.length);
		send.setAttribute("aria-label", `メモ ${notes.length} 件をエージェントに送る`);
		send.hidden = notes.length === 0;
	};
	update();

	const unwritten = () => editor !== null && editor.input.value.trim() !== editor.before.trim();

	function sendAll() {
		if (unwritten()) {
			toast("書きかけのメモがあります。追加するか取り消してから送ってください");
			editor!.input.focus();
			return;
		}
		editor?.discard();
		const sending = [...notes];
		options.deliver(message(options.path, options.commit, sending), send, () => {
			notes = notes.filter((note) => !sending.includes(note));
			update();
			place();
		});
	}

	/** The box for a new or an existing note; `show` puts it on the page. */
	function openEditor(before: string, label: string, show: (el: HTMLElement) => void, save: (text: string) => void, cancel: () => void) {
		// Something half-written is never thrown away by opening another.
		if (unwritten()) {
			editor!.input.focus();
			return;
		}
		editor?.discard();
		const input = h("textarea", { rows: "3", "aria-label": "メモ", placeholder: "この行へのメモ（⌘Enter / Ctrl+Enter で追加）" });
		input.value = before;
		const finish = (keep: boolean) => {
			const text = input.value.trim();
			if (keep && !text) return input.focus();
			editor = null;
			cancel();
			if (keep) save(text);
			update();
			options.closed();
			// Back to the line's button, for whoever works with the keyboard.
			if (add.isConnected) add.focus({ preventScroll: true });
		};
		const el = h(
			"div.diff-note.editing",
			{
				onKeydown: (event: KeyboardEvent) => {
					if (composing(event)) return;
					const submit = event.key === "Enter" && (event.metaKey || event.ctrlKey);
					if (!submit && event.key !== "Escape") return;
					event.preventDefault();
					event.stopPropagation();
					finish(submit);
				},
			},
			input,
			h(
				"div.diff-note-actions",
				null,
				textButton(label, () => finish(true), { primary: true }),
				textButton("取り消す", () => finish(false)),
			),
		);
		// `discard` closes without a redraw: the line the next box goes under must stay.
		const discard = () => {
			editor = null;
			cancel();
		};
		editor = { el, input, before, discard };
		show(el);
		input.focus();
	}

	/** A saved note, shown under its line or in the list of notes whose line is gone. */
	function noteElement(note: Note, orphan: boolean): HTMLElement {
		const el = h(
			"div.diff-note",
			null,
			h(
				"div.diff-note-body",
				null,
				orphan ? h("div.diff-note-where", null, `行が変わりました — ${note.line} 行目${note.side === "old" ? "（削除された行）" : ""}: ${note.text.slice(0, MAX_QUOTE)}`) : null,
				h("div.diff-note-text", null, note.note),
			),
			iconButton(icons.pencil, "メモを編集", () => {
				let shown: HTMLElement;
				openEditor(
					note.note,
					"保存",
					(box) => el.replaceWith((shown = box)),
					(text) => (note.note = text),
					() => shown.replaceWith(el),
				);
			}),
			iconButton(icons.close, "メモを削除", () => {
				notes = notes.filter((each) => each !== note);
				update();
				// Only this one goes: another note may be being written.
				const list = el.parentElement;
				el.remove();
				if (list?.classList.contains("diff-orphans") && !list.querySelector(".diff-note")) list.remove();
			}),
		);
		return el;
	}

	/** Show every note under its line, or above the diff if the line is no longer there. */
	function place() {
		if (editor) return;
		for (const old of body.querySelectorAll(".diff-note, .diff-orphans")) old.remove();
		const rows = [...body.querySelectorAll<HTMLElement>(NOTABLE)];
		if (rows[0] && !add.isConnected) rows[0].children[1]!.append(add);
		if (notes.length === 0) return;
		const anchors = rows.map(anchorOf);
		const last = new Map<Element, Element>();
		const orphans: Note[] = [];
		for (const note of notes) {
			const same = anchors.flatMap((at, index) => (at.side === note.side && at.text === note.text ? [index] : []));
			// Its own line number; else the same text moved, if there is no doubt which line it is.
			const index = same.find((each) => anchors[each]!.line === note.line) ?? (same.length === 1 && note.text.trim() ? same[0] : undefined);
			if (index === undefined) {
				orphans.push(note);
				continue;
			}
			note.line = anchors[index]!.line;
			const row = rows[index]!;
			const el = noteElement(note, false);
			(last.get(row) ?? row).after(el);
			last.set(row, el);
		}
		if (orphans.length) body.prepend(h("div.diff-orphans", null, ...orphans.map((note) => noteElement(note, true))));
	}

	function write(row: HTMLElement) {
		const at = anchorOf(row);
		let box: HTMLElement;
		openEditor(
			"",
			"メモを追加",
			(el) => {
				let after: Element = row;
				while (after.nextElementSibling?.classList.contains("diff-note")) after = after.nextElementSibling;
				after.after((box = el));
			},
			(note) => notes.push({ ...at, note }),
			() => box.remove(),
		);
	}

	// One button for all the rows (a diff runs to 20,000): it follows the pointer,
	// and the arrow keys once it has the keyboard.
	const add = iconButton(icons.plus, "この行にメモ（↑↓ で行を移動）", () => write(add.closest<HTMLElement>(".diff-row")!), { className: "diff-add" });
	const moveTo = (row: Element) => {
		const gutter = row.children[1]!;
		if (add.parentElement === gutter) return;
		const focused = document.activeElement === add;
		gutter.append(add);
		if (focused) add.focus({ preventScroll: true });
	};
	body.addEventListener("mouseover", (event) => {
		const row = (event.target as Element).closest(NOTABLE);
		if (row) moveTo(row);
	});
	add.addEventListener("keydown", (event) => {
		const delta = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
		if (!delta) return;
		event.preventDefault();
		let row: Element | null = add.closest(".diff-row");
		do row = delta > 0 ? (row?.nextElementSibling ?? null) : (row?.previousElementSibling ?? null);
		while (row && !row.matches(NOTABLE));
		if (!row) return;
		moveTo(row);
		add.scrollIntoView({ block: "nearest", inline: "nearest" });
	});

	return {
		bar: [send],
		place,
		/** A box is open: leave the diff as it is. */
		editing: () => editor !== null,
		closeWarning(title: string): string | null {
			if (notes.length) return `「${title}」に未送信のメモが ${notes.length} 件あります。もう一度閉じると破棄します。`;
			return unwritten() ? `「${title}」に書きかけのメモがあります。もう一度閉じると破棄します。` : null;
		},
	};
}
