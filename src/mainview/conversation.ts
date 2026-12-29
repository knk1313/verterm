// A Claude Code conversation shown over its terminal: prose as Markdown, tool
// calls folded, file edits as diffs, and a box to answer in. It reads the
// session transcript through the server (GET /api/agent/conversation) and types
// into the terminal underneath, which stays alive and sized.

import type { AgentState, TerminalStatus } from "../shared/config";
import type { ConversationItem, ConversationPage, DiffHunk } from "../shared/conversation";
import type { AgentScreen } from "./agent-screen";
import { api } from "./api";
import { badge, h, iconButton, segments, textButton } from "./dom";
import { createFindBar } from "./findbar";
import { iconFor, icons } from "./icons";
import { composing } from "./ime";
import { showImage, toast } from "./overlay";
import { decodePath } from "./paths";
import { sanitizePaste } from "./terminal-input";
import { parsePathToken } from "./terminal-links";
import { addCopyButtons, findAnchor, renderMarkdown } from "./viewers/markdown-render";
import { diffRow, languageOf } from "./viewers/diff";

/**
 * This many messages and tool calls are in the page: with more, a long session held up the app for
 * over a second as it opened. Older ones come back as the reader nears the top (or on request).
 */
const MAX_SHOWN = 80;
const OLDER_STEP = 40;
/** How near the top that is, in pixels. */
const OLDER_AHEAD = 600;
/** Searching brings back this many, to look through them too. */
const MAX_SEARCHED = 400;
/** A longer diff is cut until asked for. */
const MAX_EDIT_ROWS = 80;
/** How often to look for more while the agent works, and otherwise. */
const RUNNING_POLL_MS = 500;
const IDLE_POLL_MS = 5000;
/** A slash command that has not set the agent to work by then is one of Claude Code's own (a menu, a setting). */
const COMMAND_MS = 1500;
/** After a session ended, the processes were surely looked at again by then (POLL_MS in src/bun/terminals.ts, and the look itself). */
const PROCESS_LOOK_MS = 3000;
/** The Enter that submits goes this long after the pasted text, so it is not taken for part of the paste. */
const SUBMIT_MS = 80;
/** What stays in sight above a long reply. */
const REPLY_ABOVE = 8;
/** Claude Code takes this long to put a message stopped before any reply back into its box. */
const PUT_BACK_MS = 600;
/** After a prompt came up under a paste: by then the screen shows whether the text is still there. */
const SWALLOWED_MS = 300;
/** Claude Code reads a pasted image before it names it in its prompt: 0.1 s, 0.8 s for one of 10 MB. */
const ATTACH_MS = 8000;
/**
 * A message sent is shown at once, until the transcript has it. One taken back (Esc) never gets there: gone after this, once
 * the agent rests. Not a "!" command: it gets there only when it is done, and may run for minutes.
 */
const PENDING_MS = 5000;

const VIEWS = [
	{ value: "talk", label: "会話" },
	{ value: "terminal", label: "ターミナル" },
] as const;

type ToolItem = Extract<ConversationItem, { kind: "tool" }>;
type ResultItem = Extract<ConversationItem, { kind: "result" }>;
/** An image to go with the next message. */
interface Picture {
	el: HTMLElement;
	url: string;
	/** Where it was saved; null when that failed. */
	path: Promise<string | null>;
}
interface Block {
	item: Exclude<ConversationItem, ResultItem | { kind: "rewound" }>;
	result?: ResultItem;
	/** What a "!" command printed; undefined while it runs. */
	output?: string;
	/** The conversation went on without its output (interrupted): it does not run any more. */
	settled?: boolean;
	/** Null once taken out of the page. */
	el: HTMLElement | null;
}

export interface ConversationHost {
	/** The terminal's element: the view and its switch go into it. */
	host: HTMLElement;
	pane: string;
	paste(text: string): void;
	send(data: string): void;
	/** What the terminal underneath shows. */
	screenText(): string;
	/** Whether Claude Code shows its box to type in, or a question, there. */
	agentScreen(): AgentScreen;
	/** What its box holds there, a shell command with its "!"; null while there is none. */
	agentBox(): string | null;
	connected(): boolean;
	/** Whether a conversation comes to the front by itself (the setting). */
	auto(): boolean;
	/** Nothing is half-typed in the terminal, and no conversion is open: covering it would split what is being written. */
	quiet(): boolean;
	/** Keep the terminal under the view from taking the keyboard (or let it again). */
	cover(covered: boolean): void;
	/** Whether this tab has the keyboard. */
	focused(): boolean;
	focusTerminal(): void;
	/** Open a file the conversation names; false if it is not one of the workspace's. */
	openFile(path: string, line?: number, column?: number): Promise<boolean>;
}

export interface ConversationView {
	/** The conversation is what the tab shows (chosen, and one is known). */
	visible(): boolean;
	toggle(): void;
	/** The terminal reported a new status. */
	update(status: TerminalStatus): void;
	/** The tab came on screen or left it: nothing is read while it is not there. */
	setOnScreen(onScreen: boolean): void;
	/** The tab's place or size in the window changed, or it was shown again: the end stays in sight, if it was. */
	relayout(): void;
	/** The person was sent to the terminal for a menu: once Claude Code's box is there again (lookAgain), the conversation comes back. */
	waitsForBox(): boolean;
	lookAgain(): void;
	/** Put text into the box to answer in (after what is there), if the conversation is what the tab shows. */
	compose(text: string): boolean;
	focus(): void;
	find(): void;
	dispose(): void;
}

function toolState(block: Block): string {
	return block.result ? (block.result.ok ? "done" : "failed") : "running";
}

const STATE_NAMES: Record<string, string> = { running: "実行中", done: "完了", failed: "失敗" };

/** How many rows diffRows makes of them all. */
const rowCount = (hunks: DiffHunk[]) =>
	hunks.reduce((sum, hunk) => sum + (hunk.newStart > 1 ? 1 : 0) + hunk.lines.filter((line) => line[0] !== "\\").length, 0);

/** The diff's lines as rows marked up like a diff tab's, coloured by the file's extension: `count` of them from row `from`. */
function diffRows(hunks: DiffHunk[], file: string, from = 0, count = Number.POSITIVE_INFINITY): HTMLElement[] {
	const language = languageOf(file);
	const rows: HTMLElement[] = [];
	let at = 0;
	/** Only the rows asked for are built: colouring thousands nobody sees held up the page. */
	const add = (build: () => HTMLElement) => {
		if (at >= from && at < from + count) rows.push(build());
		at++;
	};
	for (const hunk of hunks) {
		// Lines are left out before it, unless it is the top of the file.
		if (hunk.newStart > 1) add(() => h("div.diff-row.hunk", null, h("span.diff-num"), h("span.diff-num"), h("span.diff-text", null, "⋯")));
		let oldLine = hunk.oldStart;
		let newLine = hunk.newStart;
		for (const line of hunk.lines) {
			if (line[0] === "\\") continue; // "\ No newline at end of file"
			const kind = line[0] === "+" ? "add" : line[0] === "-" ? "del" : "ctx";
			const [left, right] = [oldLine, newLine];
			add(() => diffRow(kind, left, right, line.slice(1), language));
			if (kind !== "add" && oldLine) oldLine++;
			if (kind !== "del" && newLine) newLine++;
		}
	}
	return rows;
}

export function createConversationView(host: ConversationHost): ConversationView {
	let status: TerminalStatus | null = null;
	let chosen = false;
	/** The conversation was put in front by itself for this session (conversation.auto). */
	let offered = false;
	let onScreen = false;
	let disposed = false;
	let shown = false;

	// What has been received of the session, and the part of it in the page: blocks[first..].
	let blocks: Block[] = [];
	let calls = new Map<string, Block>();
	let first = 0;
	let limit = MAX_SHOWN;
	let session: string | null = null;
	let cursor = 0;

	const list = h("div.conversation-list");
	/** Messages sent that the transcript does not have yet, and whether the agent works. */
	const pendingList = h("div.conversation-pending");
	const working = h("p.conversation-working", { hidden: true }, "作業中…");
	const older = textButton("以前のやりとりを表示", () => showOlder(), { className: "conversation-older", attrs: { hidden: true } });
	const cutNote = h("p.conversation-note", { hidden: true }, "これより前は表示していません");
	const scroll = h("div.conversation-scroll", null, h("div.conversation-column", null, cutNote, older, list, working, pendingList));
	const latest = iconButton(icons.arrowDown, "最新へ", () => toEnd(), { className: "conversation-latest", attrs: { hidden: true } });
	const askText = h("span.conversation-ask-text");
	const ask = h(
		"div.conversation-ask",
		{ hidden: true, role: "status" },
		h("span.conversation-ask-icon", { html: icons.warning }),
		askText,
		textButton("ターミナルで答える", () => visitTerminal()),
	);
	const composer = h("textarea.conversation-input", { rows: "1", placeholder: "メッセージを入力", title: "Enter で送信、Shift+Enter で改行", spellcheck: "false" });
	const stop = iconButton(icons.stop, "止める（Esc）", () => interrupt(), { className: "conversation-stop", attrs: { hidden: true } });
	const submit = iconButton(icons.arrowUp, "送る（Enter）", () => void sendMessage(), { className: "conversation-send" });
	/** Shown while the box holds a "!" command: it runs in the shell, rather than being said to the agent. */
	const shellBadge = badge("コマンド", "active", "conversation-shell-badge", { hidden: true });
	const field = h("div.conversation-composer", null, composer, shellBadge, stop, submit);
	const strip = h("div.conversation-images", { hidden: true });
	const root = h(
		"div.conversation",
		{ hidden: true },
		scroll,
		latest,
		h("div.conversation-foot", null, ask, strip, field),
	);
	const switcher = h("div.segmented.conversation-switch", { hidden: true, role: "group", "aria-label": "表示の切り替え" });
	host.host.append(root, switcher);
	const finder = createFindBar(root, () => list, {
		prepare: async () => {
			while (first > 0 && blocks.length - first < MAX_SEARCHED) showOlder();
		},
	});

	// ── following the end ──────────────────────────────

	/** The find bar is open: the messages it looks through stay. */
	const searching = () => root.querySelector(".find-bar:not([hidden])") !== null;
	let following = true;
	const atEnd = () => scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 40;
	const setFollowing = (value: boolean) => {
		following = value;
		// Back at the end: what was brought back from before may go again.
		if (value && !searching()) limit = MAX_SHOWN;
		latest.hidden = value;
	};
	const toEnd = () => {
		setFollowing(true);
		scroll.scrollTop = scroll.scrollHeight;
	};
	/** Text in the conversation is selected (to copy it): it must not move from under the pointer. */
	const selecting = () => {
		const selection = window.getSelection();
		return !!selection && !selection.isCollapsed && scroll.contains(selection.anchorNode);
	};
	/** Something was added: the end stays in sight for someone who is there. */
	const follow = () => {
		if (following && !selecting()) toEnd();
	};
	scroll.addEventListener("scroll", () => {
		setFollowing(atEnd());
		if (!following && first > 0 && scroll.scrollTop < OLDER_AHEAD) showOlder();
	}, { passive: true });
	// Something opened or closed by hand changes the height without scrolling.
	list.addEventListener("toggle", () => shown && setFollowing(atEnd()), true);

	// ── rendering ──────────────────────────────────────

	const openFile = (path: string, line?: number, column?: number) => {
		void host.openFile(path, line, column).then((opened) => {
			if (!opened) toast("このワークスペースにないファイルは開けません");
		});
	};

	const onLink = (event: MouseEvent, article: HTMLElement) => {
		const anchor = (event.target as HTMLElement).closest("a");
		if (!anchor) return;
		event.preventDefault();
		const href = anchor.getAttribute("href") ?? "";
		if (/^https?:/i.test(href)) window.open(href); // the built-in browser (see index.ts)
		else if (href.startsWith("#")) findAnchor(article, decodePath(href.slice(1)))?.scrollIntoView();
		else if (href && !/^[a-z][a-z0-9+.-]*:/i.test(href)) {
			// "src/a.ts:12" and "src/a.ts#L12", as Claude writes them.
			const { path, line, column } = parsePathToken(decodePath(href.split(/[?#]/)[0]!));
			const anchored = /#L(\d+)/.exec(href)?.[1];
			openFile(path, line ?? (anchored ? Number(anchored) : undefined), column);
		}
	};

	/**
	 * Messages that change their height later (a diagram is drawn, the pane gets narrower) must not move
	 * what is being read: the end stays in sight, or one further up keeps its place.
	 */
	const lastHeight = new WeakMap<Element, number>();
	const heights = new ResizeObserver((entries) => {
		let moved = 0;
		let changed = false;
		for (const { target } of entries) {
			if (!target.isConnected) {
				heights.unobserve(target);
				continue;
			}
			const { height, top } = target.getBoundingClientRect();
			if (height === 0) continue; // the view is hidden
			const before = lastHeight.get(target);
			lastHeight.set(target, height);
			if (before === undefined || before === height) continue;
			changed = true;
			if (top < scroll.getBoundingClientRect().top) moved += height - before;
		}
		if (!changed) return;
		if (following) follow();
		else scroll.scrollTop += moved;
	});

	const prose = (text: string): HTMLElement => {
		const { article } = renderMarkdown(text, { remoteImages: false });
		addCopyButtons(article);
		article.addEventListener("click", (event) => onLink(event, article));
		heights.observe(article);
		return h("div.conversation-assistant", null, article);
	};

	/** The state shown at the right of a tool call, and its output once opened. */
	const paintTool = (block: Block) => {
		const el = block.el;
		if (!el) return;
		const state = toolState(block);
		el.dataset.state = state;
		el.querySelector(".conversation-tool-state")!.textContent = STATE_NAMES[state]!;
		const item = block.item as ToolItem;
		if (item.edit) {
			const body = el.querySelector<HTMLElement>(".conversation-edit-body")!;
			const hunks = block.result?.hunks ?? item.edit.hunks;
			const { file } = item.edit;
			const lines = hunks.flatMap((hunk) => hunk.lines);
			const counted = (mark: string) => lines.reduce((sum, line) => sum + (line[0] === mark ? 1 : 0), 0);
			el.querySelector(".conversation-added")!.textContent = `+${counted("+")}`;
			el.querySelector(".conversation-removed")!.textContent = `−${counted("-")}`;
			const table = h("div.diff", null, ...diffRows(hunks, file, 0, MAX_EDIT_ROWS));
			const rest = rowCount(hunks) - MAX_EDIT_ROWS;
			const all = rest > 0
				? textButton(`すべて表示（残り ${rest} 行）`, () => (table.append(...diffRows(hunks, file, MAX_EDIT_ROWS)), all?.remove()), { className: "conversation-all" })
				: null;
			body.replaceChildren(table);
			if (all) body.append(all);
			if (state === "failed") body.append(h("pre.conversation-io", null, block.result!.text));
			return;
		}
		const body = el.querySelector<HTMLElement>(".conversation-tool-body")!;
		if (!(el as HTMLDetailsElement).open) return void body.replaceChildren();
		body.replaceChildren(h("pre.conversation-io", null, item.input));
		if (block.result?.text) body.append(h("pre.conversation-io.output", null, block.result.text));
	};

	/** A "!" command's output, under it in the same card. */
	const paintShell = (block: Block) => {
		if (!block.el || !(block.settled || block.output !== undefined)) return;
		block.el.querySelector(".conversation-tool-state")!.textContent = "";
		if (block.output !== undefined) block.el.append(h("pre.conversation-io.output", null, block.output));
	};

	/** A run of tool calls folds into "N件の操作"; a single one is shown as it is. */
	const paintGroup = (group: HTMLDetailsElement) => {
		const rows = [...group.querySelectorAll<HTMLElement>(".conversation-tool")];
		const single = rows.length === 1;
		group.classList.toggle("single", single);
		if (single) group.open = true;
		else if (!group.dataset.touched) group.open = false;
		const running = rows.some((row) => row.dataset.state === "running");
		const failed = rows.filter((row) => row.dataset.state === "failed").length;
		group.querySelector("summary")!.textContent = `${rows.length}件の操作${running ? "（実行中）" : ""}${failed ? `・${failed}件失敗` : ""}`;
	};

	/** What the person sent, with its images as thumbnails: pressed, one opens over the app. */
	const message = (text: string, urls: string[]): HTMLElement =>
		h(
			"div.conversation-user",
			null,
			urls.length > 0 && h("div.conversation-pictures", null, ...urls.map((src) => h("button.conversation-picture", { type: "button", title: "拡大", onClick: () => showImage(src, "送った画像") }, h("img", { src, alt: "送った画像" })))),
			text && h("div.conversation-bubble", null, text),
		);
	interface Pending {
		el: HTMLElement;
		at: number;
		urls: string[];
		text: string;
	}
	let pending: Pending[] = [];
	const isCommand = ({ text }: { text: string }) => text.startsWith("!");
	/** Compared without spaces and the images' names, and by their beginning: Claude Code may wrap a long paste. */
	const plain = (text: string) => text.replace(/\[Image #\d+\]|\s/g, "");
	/** Claude Code's box holds this text. After a command it may suggest the rest of an earlier one, which looks the same as typed. */
	const holds = (box: string, text: string) => (isCommand({ text }) ? plain(box).startsWith(plain(text)) : plain(box) === plain(text));
	/** The transcript has the message: not just any, as one typed in the terminal may come first. */
	const arrived = ({ text, urls }: Pending, item: ConversationItem) =>
		item.kind === "shell" ? text.startsWith("!") && plain(text.slice(1)) === plain(item.command)
		: item.kind === "user" && (item.images?.length ?? 0) === urls.length && (text ? plain(item.text).includes(plain(text).slice(0, 60)) : !item.text);
	const dropPending = (gone: typeof pending) => {
		for (const { el, urls } of gone) {
			el.remove();
			for (const url of urls) URL.revokeObjectURL(url);
		}
		pending = pending.filter((each) => !gone.includes(each));
	};

	const append = (block: Block, container: HTMLElement) => {
		const { item } = block;
		if (item.kind === "user") block.el = message(item.text, (item.images ?? []).map((image) => api.conversationImageUrl(host.pane, session!, image)));
		else if (item.kind === "note") block.el = h("p.conversation-note", null, item.text);
		else if (item.kind === "output") block.el = h("pre.conversation-io.output", null, item.text);
		else if (item.kind === "shell") {
			block.el = h(
				"section.conversation-shell",
				null,
				h(
					"header.conversation-shell-head",
					null,
					h("span.conversation-icon", { html: icons.terminal }),
					h("span.conversation-shell-command", null, item.command),
					h("span.conversation-tool-state", null, STATE_NAMES.running!),
				),
			);
			paintShell(block);
		} else if (item.kind === "assistant") block.el = prose(item.text);
		else if (item.edit) {
			const { file } = item.edit;
			const cwd = status?.cwdPath;
			const name = cwd && file.startsWith(`${cwd}/`) ? file.slice(cwd.length + 1) : file;
			block.el = h(
				"section.conversation-edit",
				null,
				h(
					"header.conversation-edit-head",
					null,
					h("span.conversation-icon", { html: iconFor(file) }),
					h("button.conversation-file", { title: file, onClick: () => openFile(file) }, name),
					h("span.conversation-added"),
					h("span.conversation-removed"),
					h("span.conversation-tool-state"),
				),
				h("div.conversation-edit-body"),
			);
		} else {
			const icon = item.name === "Bash" ? icons.terminal : item.name === "Read" ? icons.file : /^(Grep|Glob|WebSearch)$/.test(item.name) ? icons.search : /^Web/.test(item.name) ? icons.globe : icons.bolt;
			const row = h(
				"details.conversation-tool",
				null,
				h(
					"summary",
					null,
					h("span.conversation-icon", { html: icon }),
					h("span.conversation-tool-name", null, item.name),
					h("span.conversation-tool-summary", null, item.summary),
					h("span.conversation-tool-state"),
				),
				h("div.conversation-tool-body"),
			);
			// Input and output are put in when first opened: a long session has hundreds of these.
			row.addEventListener("toggle", () => paintTool(block));
			block.el = row;
			let group = container.lastElementChild as HTMLDetailsElement | null;
			if (!group?.classList.contains("conversation-tools")) {
				group = h("details.conversation-tools", null, h("summary"), h("div.conversation-tools-body"));
				const made = group;
				group.firstElementChild!.addEventListener("click", () => (made.dataset.touched = "true"));
				container.append(group);
			}
			group.lastElementChild!.append(row);
			paintTool(block);
			paintGroup(group);
			return;
		}
		container.append(block.el);
		if (item.kind === "tool") paintTool(block);
	};

	const takeOut = (block: Block) => {
		const group = block.el?.closest<HTMLDetailsElement>(".conversation-tools");
		block.el?.remove();
		block.el = null;
		if (group?.querySelector(".conversation-tool")) paintGroup(group);
		else group?.remove();
	};
	/** Take the oldest ones out of the page once there are too many. */
	const trim = () => {
		while (blocks.length - first > limit) takeOut(blocks[first++]!);
		older.hidden = first === 0;
	};
	/** The person took back their message that begins at byte `from`: it goes, with all that came after it. */
	const rewind = (from: number) => {
		const at = blocks.findIndex(({ item }) => "at" in item && item.at >= from);
		if (at < 0) return;
		for (const block of blocks.splice(at)) takeOut(block);
		first = Math.min(first, blocks.length);
		while (first > 0 && blocks.length - first < OLDER_STEP) showOlder();
		older.hidden = first === 0;
	};

	const showOlder = () => {
		const from = Math.max(0, first - OLDER_STEP);
		const earlier = h("div");
		for (const block of blocks.slice(from, first)) append(block, earlier);
		const height = scroll.scrollHeight;
		// One run of tool calls, cut in two by the step: put its rows back together.
		const [above, below] = [earlier.lastElementChild, list.firstElementChild] as (HTMLDetailsElement | null)[];
		if (above?.matches(".conversation-tools") && below?.matches(".conversation-tools")) {
			below.lastElementChild!.prepend(...above.lastElementChild!.childNodes);
			above.remove();
			paintGroup(below);
		}
		list.prepend(...earlier.childNodes);
		limit += first - from;
		first = from;
		older.hidden = first === 0;
		scroll.scrollTop += scroll.scrollHeight - height;
	};

	const clear = () => {
		// What was sent stays: the first message after /clear is waiting for the new session's transcript.
		blocks = [];
		calls = new Map();
		first = 0;
		limit = MAX_SHOWN;
		list.replaceChildren();
		older.hidden = true;
		cutNote.hidden = true;
		setFollowing(true);
	};

	/** The last "!" command, if it has no output yet and may still run. */
	const runningShell = () => {
		const command = blocks.findLast(({ item }) => item.kind === "shell");
		return command && command.output === undefined && !command.settled ? command : null;
	};
	const settleShell = () => {
		const command = runningShell();
		if (!command) return;
		command.settled = true;
		paintShell(command);
	};

	const apply = (page: ConversationPage) => {
		if (page.reset) clear();
		session = page.session;
		cursor = page.cursor;
		if (page.truncated) cutNote.hidden = false;
		for (const item of page.items) {
			const sent = pending.findIndex((each) => arrived(each, item));
			// A command sent before it is not to come any more: it was stopped in the terminal.
			if (sent >= 0) dropPending(pending.filter((each, index) => index === sent || (index < sent && isCommand(each))));
		}
		if (status?.agentState?.state !== "running") {
			// Stopped in the terminal, a command is back in Claude Code's box.
			const back = pending.some(isCommand) ? host.agentBox() : null;
			dropPending(pending.filter((each) => Date.now() - each.at > PENDING_MS && (!isCommand(each) || (back !== null && holds(back, each.text)))));
		}
		if (page.items.length === 0) return;
		let before = blocks.length;
		const answered: Block[] = [];
		for (const item of page.items) {
			if (item.kind === "rewound") {
				rewind(item.from);
				before = Math.min(before, blocks.length);
				continue;
			}
			if (item.kind === "result") {
				const call = calls.get(item.id);
				if (!call) continue; // asked for before the part that was read
				call.result = item;
				answered.push(call);
				continue;
			}
			if (item.kind === "output") {
				const command = blocks.findLast((each) => each.item.kind === "shell");
				if (command && command.output === undefined) {
					command.output = item.text;
					paintShell(command); // one not drawn yet gets it as it is drawn
					continue;
				}
			}
			if (item.kind !== "tool" && item.kind !== "output") settleShell();
			const block: Block = { item, el: null };
			blocks.push(block);
			if (item.kind === "tool") calls.set(item.id, block);
		}
		// Of a session just opened it is not known whether its last command still runs.
		if (page.reset) settleShell();
		// Not while the person reads further up: what they read would move. Before
		// appending, so that of a long first read only what stays is drawn.
		if (following && !searching() && !selecting()) trim();
		for (const block of blocks.slice(Math.max(first, before))) append(block, list);
		for (const call of answered) {
			// One that came with its answer was drawn with it just now.
			if (blocks.indexOf(call, before) < 0) paintTool(call);
			const group = call.el?.closest<HTMLDetailsElement>(".conversation-tools");
			if (group) paintGroup(group);
		}
		follow();
		const last = blocks.at(-1);
		if (!page.reset && blocks.length > before && last?.item.kind === "assistant") reply = last;
		showReplyStart();
	};

	/** The reply that came last, until it was brought to its beginning (see showReplyStart). */
	let reply: Block | null = null;
	/**
	 * A turn that ends in a reply taller than the view: from its beginning, where the reading starts. Not
	 * while the agent works (the end is followed then), nor once the person scrolled.
	 */
	const showReplyStart = () => {
		if (!reply?.el || !shown || status?.agentState?.state === "running") return;
		const { el } = reply;
		reply = null;
		if (!following || selecting() || searching() || el.offsetHeight <= scroll.clientHeight) return;
		scroll.scrollTop += el.getBoundingClientRect().top - scroll.getBoundingClientRect().top - REPLY_ABOVE;
		setFollowing(false);
	};

	// ── reading ────────────────────────────────────────

	let timer: ReturnType<typeof setTimeout> | null = null;
	let reading = false;
	let again = false;

	const schedule = (delay: number) => {
		if (timer !== null) clearTimeout(timer);
		timer = shown && onScreen && !disposed ? setTimeout(() => void read(), delay) : null;
	};

	const read = async () => {
		if (reading) {
			again = true;
			return;
		}
		reading = true;
		again = false;
		let more = false;
		try {
			if (!document.hidden) {
				const page = await api.conversation(host.pane, cursor, session);
				if (disposed) return;
				apply(page);
				drawWork();
				drawAsk();
				more = page.more === true;
			}
		} catch {
			// The server is busy or gone: the next turn tries again.
		} finally {
			reading = false;
		}
		schedule(more || again ? 0 : status?.agentState?.state === "running" || runningShell() || pending.length > 0 ? RUNNING_POLL_MS : IDLE_POLL_MS);
	};

	// ── answering ──────────────────────────────────────

	const resize = () => {
		const command = composer.value.startsWith("!");
		field.classList.toggle("shell", command);
		shellBadge.hidden = !command;
		submit.title = command ? "コマンドを実行（Enter）" : "送る（Enter）";
		composer.style.height = "auto";
		composer.style.height = `${composer.scrollHeight}px`;
		if (following) toEnd();
	};
	/** Waiting, and not known to be merely idle: a permission prompt may be up, where Enter would answer it. */
	const asking = (state: AgentState | null | undefined) => state?.state === "waiting" && state.asking !== false;
	/** The shell's own prompt is in front (the agent ended or was suspended): what is sent now would run as a command. */
	const atShell = () => !status?.process;
	/** When the session shown was over (0: it goes on). Until the processes are looked at again, the agent may be gone too. */
	let overAt = 0;
	/** Read what was added to the transcript, now. */
	const catchUp = async () => {
		while (reading) await new Promise((resolve) => setTimeout(resolve, 20));
		await read();
	};
	let sending = false;
	let warned = 0;
	/** The beginning of a message taken back because a prompt came up. Behind the prompt its text may be in the terminal's box after all. */
	let takenBack = "";

	let pictures: Picture[] = [];
	const setPictures = (next: Picture[]) => {
		pictures = next;
		strip.replaceChildren(...pictures.map(({ el }) => el));
		strip.hidden = pictures.length === 0;
		if (following) toEnd();
	};
	const removePicture = (picture: Picture) => {
		URL.revokeObjectURL(picture.url);
		if (pictures.includes(picture)) setPictures(pictures.filter((each) => each !== picture));
	};
	const addPicture = (image: File) => {
		const url = URL.createObjectURL(image);
		const remove = iconButton(icons.close, "画像を外す", () => {
			removePicture(picture);
			composer.focus({ preventScroll: true });
		});
		const picture: Picture = {
			url,
			el: h("div.conversation-image", null, h("button.conversation-image-open", { type: "button", title: "拡大", onClick: () => showImage(url, "貼り付けた画像") }, h("img", { src: url, alt: "貼り付けた画像" })), remove),
			path: api.saveImage(image).catch((error: unknown) => {
				toast(error instanceof Error ? error.message : String(error), "error");
				removePicture(picture);
				return null;
			}),
		};
		setPictures([...pictures, picture]);
	};
	/**
	 * How many images Claude Code's prompt names ("[Image #1]"; a narrow pane may break the line inside one). Not
	 * the whole screen: earlier messages name theirs, and a resumed session counts from 1 again.
	 */
	const namedImages = () => {
		const screen = host.screenText().replace(/\s/g, "");
		return screen.slice(Math.max(0, screen.lastIndexOf("❯"))).match(/\[Image#\d+\]/g)?.length ?? 0;
	};
	/** Paste an image's path by itself, which Claude Code turns into the image. Resolves to whether it did. */
	const attach = async (path: string): Promise<boolean> => {
		const before = namedImages();
		host.paste(path.replace(/[\s'"()\\]/g, "\\$&"));
		for (const end = Date.now() + ATTACH_MS; Date.now() < end; ) {
			await new Promise((resolve) => setTimeout(resolve, 50));
			if (disposed || overAt || atShell() || asking(status?.agentState)) return false;
			if (namedImages() > before) return true;
		}
		return false;
	};

	/** The last stop's look at Claude Code's box (see interrupt). */
	let stopped: Promise<void> = Promise.resolve();
	let stoppedAt = 0;
	/**
	 * Stop the agent. Stopped before any reply, Claude Code puts the message back into its own box, under this
	 * view, where the next message would be joined to it: it is taken from there into the box here.
	 */
	const interrupt = () => {
		const asked = blocks.findLast(({ item }) => item.kind === "user")?.item;
		const text = pending.at(-1)?.text ?? (asked?.kind === "user" ? asked.text : "");
		// Pressed again (or held): Claude Code takes a second Esc as "empty the box".
		if (Date.now() - stoppedAt < PUT_BACK_MS) return;
		stoppedAt = Date.now();
		// With the agent at rest, what is stopped is a command of its own: it never gets into the transcript now.
		const commands = status?.agentState?.state === "running" ? [] : pending.filter(isCommand);
		host.send("\x1b");
		stopped = new Promise((resolve) => setTimeout(resolve, PUT_BACK_MS)).then(() => {
			dropPending(commands);
			drawWork();
			const held = disposed || !shown || !text ? null : host.agentBox();
			// Only the same text (a long one is named, not shown; after a command, a suggestion may follow): anything else there was typed by the person.
			const named = held !== null && text.includes("\n") && /^\[Pastedtext#\d+\+\d+lines\]$/.test(held.replace(/\s/g, ""));
			if (held === null || (!named && !holds(held, text))) return;
			host.send("\x15".repeat(2 * held.split("\n").length)); // Ctrl+U: a line, and the line end (or the "!") before it
			composer.value = composer.value ? `${text}\n${composer.value}` : text;
			resize();
		});
	};

	/** Claude Code's box was seen: this version's screen can be read, so a screen without it takes no message. */
	let boxSeen = false;
	/** The screen, looked at again for a moment if it shows no box: it may be half drawn. */
	const settledScreen = async (): Promise<AgentScreen> => {
		for (let tries = 0; ; tries++) {
			const screen = host.agentScreen();
			boxSeen ||= screen === "box";
			if (screen !== null || !boxSeen || tries === 4) return screen;
			await new Promise((resolve) => setTimeout(resolve, 60));
		}
	};

	const sendMessage = async () => {
		const text = sanitizePaste(composer.value.replace(/\r\n?/g, "\n"));
		if ((!text.trim() && pictures.length === 0)) return;
		if (sending) return toast("前のメッセージを送っています。少し待ってください");
		if (pictures.length > 0 && /^(!|\/[\w:-]+(\s|$))/.test(text)) return toast("! と / のコマンドに画像は付けられません");
		if (!host.connected()) return toast("ターミナルにつながっていません", "error");
		if (atShell()) return toast("Claude Code が動いていません", "error");
		if (overAt && Date.now() - overAt < PROCESS_LOOK_MS) return toast("会話を切り替えています。少し待ってください");
		if (asking(status?.agentState)) return toast("先にターミナルで確認に答えてください");
		// What is on screen may be a second old: look again, so that a tool that started meanwhile is seen.
		// The box is emptied first: what is typed while waiting is the next message.
		sending = true;
		composer.value = "";
		const sent = pictures;
		setPictures([]);
		resize();
		const giveBack = () => {
			sending = false;
			composer.value = text && composer.value ? `${text}\n${composer.value}` : text || composer.value;
			setPictures([...sent, ...pictures]);
			resize();
		};
		const paths = await Promise.all(sent.map(({ path }) => path));
		if (paths.includes(null)) {
			// Its own message said why. The others stay, to be sent without it.
			giveBack();
			return setPictures(pictures.filter((picture) => paths[sent.indexOf(picture)] !== null));
		}
		await stopped;
		await catchUp();
		const screen = await settledScreen();
		if (disposed) return;
		if (!host.connected() || overAt || atShell() || asking(status?.agentState) || screen === "question") {
			giveBack();
			return toast("送れませんでした。もう一度送ってください");
		}
		if (boxSeen && screen === null) {
			// A menu, or the whole transcript: what is pasted there is lost.
			giveBack();
			toast("ターミナルで開いている画面を閉じると、送れます");
			return visitMenu();
		}
		// A command is there (stopped in the terminal, or half-written): the message would be made part of it, and run.
		const left = host.agentBox()?.startsWith("!") || (takenBack && plain(host.screenText()).includes(`❯${takenBack}`));
		takenBack = "";
		if (left) {
			giveBack();
			toast("前の文字がターミナルの入力欄に残っています");
			return choose(false);
		}
		// The hook may report a permission prompt seconds after it appears: while a
		// tool has not answered, ask for a second Enter before typing into it.
		// Idle, only this turn's count: a call cut short by a crash never gets its answer.
		// Its box is on screen: no prompt is up, and Claude Code queues the message by itself.
		const since = screen === "box" ? blocks.length : status?.agentState?.state === "running" ? first : blocks.findLastIndex(({ item }) => item.kind === "user" || item.kind === "shell" || item.kind === "note") + 1;
		if (blocks.slice(since).some((block) => block.item.kind === "tool" && !block.result) && Date.now() - warned > 4000) {
			warned = Date.now();
			giveBack();
			return toast("ツールの実行中です。ターミナルに確認が出ていなければ、もう一度送ってください");
		}
		warned = 0;
		const before = status?.agentState;
		if (text.trim()) host.paste(sent.length > 0 ? `${text} ` : text);
		toEnd();
		await new Promise((resolve) => setTimeout(resolve, SUBMIT_MS));
		let attached = 0;
		while (attached < paths.length && (await attach(paths[attached]!))) attached++;
		sending = false;
		if (disposed) return;
		if (attached < sent.length) setPictures([...sent.slice(attached), ...pictures]); // to be sent again
		/** Not sent after all: the images attached are the terminal's now. */
		const leave = () => {
			for (const { url } of sent.slice(0, attached)) URL.revokeObjectURL(url);
		};
		// A prompt came up in between: this Enter would answer it. The screen is read again right before the
		// Enter: the reports, and the look at the screen they are corrected by, are behind it.
		const now = await settledScreen();
		// No box, but the end of the text is on screen: a way of drawing the box that is not known here.
		if (now === "question" || asking(status?.agentState) || (now === null && screen === "box" && !plain(host.screenText()).includes(plain(text).slice(-20)))) {
			leave();
			// The prompt may have swallowed what was pasted: then it goes back into the box here.
			await new Promise((resolve) => setTimeout(resolve, SWALLOWED_MS));
			if (disposed) return;
			if (attached === 0 && !plain(host.screenText()).includes(plain(text).slice(0, 20))) {
				composer.value = composer.value ? `${text}\n${composer.value}` : text;
				resize();
				takenBack = plain(text).slice(0, 20);
				return toast("確認が出たので、まだ送っていません");
			}
			toast("確認が出ました。文字はターミナルに残っています");
			return choose(false);
		}
		if (overAt || atShell()) {
			toast("Claude Code が終わりました。文字はターミナルに残っています");
			leave();
			return choose(false);
		}
		if (attached < sent.length) {
			toast("画像を付けられませんでした。文字はターミナルに、画像は入力欄に残っています", "error");
			leave();
			return choose(false);
		}
		// The person went to the terminal while the images were read, and may be typing there.
		if (sent.length > 0 && !shown) {
			leave();
			return toast("まだ送っていません。ターミナルで確かめて Enter を押してください");
		}
		host.send("\r");
		const urls = sent.map(({ url }) => url);
		if (!text.startsWith("/")) { // a command need not get into the transcript
			const el = message(text.trim(), urls);
			pending.push({ el, at: Date.now(), urls, text: text.trim() });
			pendingList.append(el);
			drawWork();
			toEnd();
		}
		// A command of Claude Code's own may open a menu, which only the terminal shows. One that starts the agent stays here.
		// /clear has nothing more to show: the view waits for the new session (see draw).
		if (text.startsWith("/") && !/^\/clear\s*$/.test(text)) {
			setTimeout(() => {
				const now = status?.agentState;
				if (disposed || !shown || (now?.state === "running" && now.since !== before?.since)) return;
				// No menu: the next message may be half-written already.
				if (host.agentScreen() === "box") return toast("結果はターミナルに出ています");
				toast("コマンドの続きはターミナルに出ます");
				// Written on meanwhile: not split in two. (sendMessage sends nothing into a menu.)
				if (!composer.value) visitMenu();
			}, COMMAND_MS);
		}
		schedule(RUNNING_POLL_MS / 2);
	};

	composer.addEventListener("input", resize);
	composer.addEventListener("paste", (event) => {
		const images = [...(event.clipboardData?.files ?? [])].filter((file) => file.type.startsWith("image/"));
		if (images.length === 0) return;
		// Some apps add a picture of the text they copy (a spreadsheet's cells): the text is meant. A copied file brings only its name.
		const text = event.clipboardData!.getData("text/plain").trim();
		// One copied from a web page, its address.
		if (text && !/^[a-z]+:\S+$/i.test(text) && !images.some((file) => text.endsWith(file.name))) return;
		event.preventDefault();
		for (const image of images) addPicture(image);
	});
	composer.addEventListener("keydown", (event) => {
		// As in the terminal, Esc stops the agent (not the Esc that gives up an IME conversion).
		if (event.key === "Escape" && !composing(event) && !stop.hidden) {
			event.preventDefault();
			interrupt();
			return;
		}
		// The Enter that confirms an IME conversion must not send (see ime.ts).
		if (composing(event) || event.key !== "Enter" || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
		event.preventDefault();
		void sendMessage();
	});

	// ── showing ────────────────────────────────────────

	/** Whether something runs. No hook tells of a "!" command: that it was sent and is not in the transcript yet does, or its card. */
	const drawWork = () => {
		const running = status?.agentState?.state === "running" || pending.some(isCommand);
		stop.hidden = !running && !runningShell();
		if (working.hidden === !running) return;
		working.hidden = !running;
		if (shown) follow();
	};

	/** The person is in the terminal to answer a question (see visitTerminal). */
	let visiting = false;
	/** ...or for a menu, which is over once Claude Code's box is there again. */
	let inMenu = false;
	/** What is asked: as the transcript's reader found it, or, seconds before that, the call that has no answer yet. */
	const drawAsk = () => {
		if (ask.hidden) return;
		const state = status?.agentState;
		const call = blocks.findLast(({ item, result }) => item.kind === "tool" && !result)?.item as ToolItem | undefined;
		askText.textContent =
			(state?.asking && state.detail) ||
			(!call ? "Claude Code が入力を待っています"
			: call.name === "ExitPlanMode" ? "計画を承認しますか"
			: call.name === "AskUserQuestion" && call.summary ? call.summary
			: `${call.name}(${call.summary}) の実行を許可しますか`);
	};

	const draw = () => {
		// After /clear the session is over but Claude Code goes on: the view waits for the next one, rather
		// than leave the person in the terminal with their next message hidden.
		const known = status?.conversation === true || (shown && status?.agent === "claude" && status.process !== null);
		overAt = status?.conversation || !known ? 0 : overAt || Date.now();
		if (!known) {
			chosen = false;
			offered = false;
			dropPending(pending.filter(isCommand)); // ended with the session
		} else if (!offered && (chosen || !host.auto() || host.quiet())) {
			// Once per session: after that, the tab keeps what the person chose. (Not quiet: the next status tries again.)
			offered = true;
			chosen ||= host.auto();
		}
		if (visiting && !asking(status?.agentState) && (!known || (inMenu ? host.agentBox()?.trim() === "" || (host.agentScreen() === "box" && host.quiet()) : host.quiet()))) {
			visiting = inMenu = false;
			chosen = known;
		}
		// Also while the conversation is not known yet: choosing it says what is missing (see explain).
		switcher.hidden = !known && !claudeInFront();
		const view = chosen ? "talk" : "terminal";
		// Redrawn only when it changed: a status comes with every line the agent prints, and a button
		// replaced between the press and the release of a click never gets the click.
		if (switcher.dataset.view !== view) {
			switcher.dataset.view = view;
			switcher.replaceChildren(...segments(VIEWS, view, (next) => choose(next === "talk"), (each) => ({ "aria-pressed": String(each === view) })));
		}
		const state = status?.agentState;
		drawWork();
		const hid = ask.hidden;
		ask.hidden = !asking(state);
		drawAsk();
		// The card takes height from the conversation: keep its end in sight.
		if (shown && hid !== ask.hidden) follow();
		if (chosen === shown) return;
		shown = chosen;
		const hadKeyboard = host.host.contains(document.activeElement);
		root.hidden = !shown;
		host.cover(shown);
		if (shown) {
			if (following) toEnd();
			schedule(0);
			// It may have come by itself: the keyboard follows only from this terminal, never from another place.
			if (hadKeyboard) composer.focus({ preventScroll: true });
		} else {
			finder.close();
			schedule(0); // stops the reading
			if (hadKeyboard && host.focused()) host.focusTerminal();
		}
	};

	const claudeInFront = () => status?.agent === "claude" && status.process !== null;
	/** Claude Code runs, but nothing said which conversation it is. */
	const explain = async () => {
		const hooked = await api.agentHooks().then((hooks) => hooks.claude, () => true);
		toast(
			hooked
				? "メッセージを1つ送ると、会話を表示できます"
				: "設定の「エージェント」で、Claude Code の状態を登録してください",
		);
	};

	/** To the terminal only to answer a question: the conversation comes back once Claude Code goes on (see draw). */
	const visitTerminal = () => {
		choose(false);
		visiting = true;
	};
	/** To the terminal for a menu a command opened. */
	const visitMenu = () => {
		visitTerminal();
		inMenu = true;
	};

	const choose = (talk: boolean) => {
		visiting = inMenu = false;
		if (talk && shown) return composer.focus();
		if (talk && !status?.conversation) return void explain();
		chosen = talk;
		draw();
		if (shown) composer.focus();
		else host.focusTerminal();
	};

	// A button here does not take the keyboard from the box.
	root.addEventListener("mousedown", (event) => {
		const target = event.target as HTMLElement;
		if (target.closest("button, summary") && !target.closest(".find-bar")) event.preventDefault();
	});
	// A click that selects nothing gives the keyboard back to the box.
	scroll.addEventListener("click", (event) => {
		if (window.getSelection()?.isCollapsed && !(event.target as HTMLElement).closest("button, a, summary, input")) composer.focus({ preventScroll: true });
	});

	let lastState = "";
	return {
		visible: () => shown,
		toggle() {
			if (shown || status?.conversation || claudeInFront()) choose(!chosen);
			else toast("このタブには Claude Code の会話がありません");
		},
		update(next) {
			status = next;
			const state = JSON.stringify(next.agentState);
			draw();
			if (state === lastState) return;
			lastState = state;
			showReplyStart();
			if (shown) schedule(0);
		},
		setOnScreen(value) {
			if (onScreen === value) return;
			onScreen = value;
			if (value && shown && following) toEnd();
			schedule(0);
		},
		waitsForBox: () => inMenu,
		lookAgain: () => draw(),
		relayout() {
			if (shown && following) toEnd();
		},
		compose(text) {
			if (!shown) return false;
			composer.value = composer.value.trim() ? `${composer.value.trimEnd()}\n\n${text}` : text;
			resize();
			return true;
		},
		focus: () => composer.focus({ preventScroll: true }),
		find: () => finder.open(),
		dispose() {
			disposed = true;
			for (const { url } of pictures) URL.revokeObjectURL(url);
			dropPending(pending);
			heights.disconnect();
			if (timer !== null) clearTimeout(timer);
			finder.close();
		},
	};
}
