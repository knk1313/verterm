// A Claude Code conversation shown over its terminal: prose as Markdown, tool
// calls folded, file edits as diffs, and a box to answer in. It reads the
// session transcript through the server (GET /api/agent/conversation) and types
// into the terminal underneath, which stays alive and sized.

import type { AgentState, TerminalStatus } from "../shared/config";
import type { ConversationItem, ConversationPage, DiffHunk } from "../shared/conversation";
import { api } from "./api";
import { h, iconButton, segments, textButton } from "./dom";
import { createFindBar } from "./findbar";
import { iconFor, icons } from "./icons";
import { composing } from "./ime";
import { toast } from "./overlay";
import { decodePath } from "./paths";
import { sanitizePaste } from "./terminal-input";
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
const RUNNING_POLL_MS = 1000;
const IDLE_POLL_MS = 5000;
/** A slash command that has not set the agent to work by then is one of Claude Code's own (a menu, a setting). */
const COMMAND_MS = 1500;
/** After a session ended, the processes were surely looked at again by then (POLL_MS in src/bun/terminals.ts, and the look itself). */
const PROCESS_LOOK_MS = 3000;
/** The Enter that submits goes this long after the pasted text, so it is not taken for part of the paste. */
const SUBMIT_MS = 80;

const VIEWS = [
	{ value: "talk", label: "会話" },
	{ value: "terminal", label: "ターミナル" },
] as const;

type ToolItem = Extract<ConversationItem, { kind: "tool" }>;
type ResultItem = Extract<ConversationItem, { kind: "result" }>;
interface Block {
	item: Exclude<ConversationItem, ResultItem>;
	result?: ResultItem;
	/** Null once taken out of the page. */
	el: HTMLElement | null;
}

export interface ConversationHost {
	/** The terminal's element: the view and its switch go into it. */
	host: HTMLElement;
	pane: string;
	paste(text: string): void;
	send(data: string): void;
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
	openFile(path: string): Promise<boolean>;
}

export interface ConversationView {
	/** The conversation is what the tab shows (chosen, and one is known). */
	visible(): boolean;
	toggle(): void;
	/** The terminal reported a new status. */
	update(status: TerminalStatus): void;
	/** The tab came on screen or left it: nothing is read while it is not there. */
	setOnScreen(onScreen: boolean): void;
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
	const older = textButton("以前のやりとりを表示", () => showOlder(), { className: "conversation-older", attrs: { hidden: true } });
	const cutNote = h("p.conversation-note", { hidden: true }, "これより前は表示していません");
	const scroll = h("div.conversation-scroll", null, h("div.conversation-column", null, cutNote, older, list));
	const latest = iconButton(icons.arrowDown, "最新へ", () => toEnd(), { className: "conversation-latest", attrs: { hidden: true } });
	const askText = h("span.conversation-ask-text");
	const ask = h(
		"div.conversation-ask",
		{ hidden: true, role: "status" },
		h("span.conversation-ask-icon", { html: icons.warning }),
		askText,
		textButton("ターミナルで答える", () => choose(false)),
	);
	const composer = h("textarea.conversation-input", { rows: "1", placeholder: "メッセージを入力", title: "Enter で送信、Shift+Enter で改行", spellcheck: "false" });
	const stop = iconButton(icons.stop, "止める（Esc を送る）", () => host.send("\x1b"), { className: "conversation-stop", attrs: { hidden: true } });
	const submit = iconButton(icons.arrowUp, "送る（Enter）", () => void sendMessage(), { className: "conversation-send" });
	const root = h(
		"div.conversation",
		{ hidden: true },
		scroll,
		latest,
		h("div.conversation-foot", null, ask, h("div.conversation-composer", null, composer, stop, submit)),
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
	scroll.addEventListener("scroll", () => {
		setFollowing(atEnd());
		if (!following && first > 0 && scroll.scrollTop < OLDER_AHEAD) showOlder();
	}, { passive: true });
	// Something opened or closed by hand changes the height without scrolling.
	list.addEventListener("toggle", () => shown && setFollowing(atEnd()), true);

	// ── rendering ──────────────────────────────────────

	const openFile = (path: string) => {
		void host.openFile(path).then((opened) => {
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
		else if (href && !/^[a-z][a-z0-9+.-]*:/i.test(href)) openFile(decodePath(href.split(/[?#]/)[0]!));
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
		if (following) toEnd();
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

	const append = (block: Block, container: HTMLElement) => {
		const { item } = block;
		if (item.kind === "user") block.el = h("div.conversation-user", null, h("div.conversation-bubble", null, item.text));
		else if (item.kind === "note") block.el = h("p.conversation-note", null, item.text);
		else if (item.kind === "assistant") block.el = prose(item.text);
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

	/** Take the oldest ones out of the page once there are too many. */
	const trim = () => {
		while (blocks.length - first > limit) {
			const block = blocks[first++]!;
			const group = block.el?.closest<HTMLDetailsElement>(".conversation-tools");
			block.el?.remove();
			block.el = null;
			if (group?.querySelector(".conversation-tool")) paintGroup(group);
			else group?.remove();
		}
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
		blocks = [];
		calls = new Map();
		first = 0;
		limit = MAX_SHOWN;
		list.replaceChildren();
		older.hidden = true;
		cutNote.hidden = true;
		setFollowing(true);
	};

	const apply = (page: ConversationPage) => {
		if (page.reset) clear();
		session = page.session;
		cursor = page.cursor;
		if (page.truncated) cutNote.hidden = false;
		if (page.items.length === 0) return;
		const before = blocks.length;
		const answered: Block[] = [];
		for (const item of page.items) {
			if (item.kind === "result") {
				const call = calls.get(item.id);
				if (!call) continue; // asked for before the part that was read
				call.result = item;
				answered.push(call);
				continue;
			}
			const block: Block = { item, el: null };
			blocks.push(block);
			if (item.kind === "tool") calls.set(item.id, block);
		}
		// Not while the person reads further up: what they read would move. Before
		// appending, so that of a long first read only what stays is drawn.
		if (following && !searching()) trim();
		for (const block of blocks.slice(Math.max(first, before))) append(block, list);
		for (const call of answered) {
			// One that came with its answer was drawn with it just now.
			if (blocks.indexOf(call, before) < 0) paintTool(call);
			const group = call.el?.closest<HTMLDetailsElement>(".conversation-tools");
			if (group) paintGroup(group);
		}
		if (following) toEnd();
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
				more = page.more === true;
			}
		} catch {
			// The server is busy or gone: the next turn tries again.
		} finally {
			reading = false;
		}
		schedule(more || again ? 0 : status?.agentState?.state === "running" ? RUNNING_POLL_MS : IDLE_POLL_MS);
	};

	// ── answering ──────────────────────────────────────

	const resize = () => {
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

	const sendMessage = async () => {
		const text = sanitizePaste(composer.value.replace(/\r\n?/g, "\n"));
		if (!text.trim() || sending) return;
		if (!host.connected()) return toast("ターミナルにつながっていません", "error");
		if (atShell()) return toast("Claude Code が動いていません", "error");
		if (overAt && Date.now() - overAt < PROCESS_LOOK_MS) return toast("会話を切り替えています。少し待ってください");
		if (asking(status?.agentState)) return toast("先にターミナルで確認に答えてください");
		// What is on screen may be a second old: look again, so that a tool that started meanwhile is seen.
		// The box is emptied first: what is typed while waiting is the next message.
		sending = true;
		composer.value = "";
		resize();
		const giveBack = () => {
			sending = false;
			composer.value = composer.value ? `${text}\n${composer.value}` : text;
			resize();
		};
		await catchUp();
		if (disposed) return;
		if (!host.connected() || overAt || atShell() || asking(status?.agentState)) {
			giveBack();
			return toast("送れませんでした。もう一度送ってください");
		}
		// The hook may report a permission prompt seconds after it appears: while a
		// tool has not answered, ask for a second Enter before typing into it.
		// Idle, only this turn's count: a call cut short by a crash never gets its answer.
		const since = status?.agentState?.state === "running" ? first : blocks.findLastIndex(({ item }) => item.kind === "user" || item.kind === "note") + 1;
		if (blocks.slice(since).some((block) => block.item.kind === "tool" && !block.result) && Date.now() - warned > 4000) {
			warned = Date.now();
			giveBack();
			return toast("ツールの実行中です。ターミナルに確認が出ていなければ、もう一度送ってください");
		}
		warned = 0;
		const before = status?.agentState;
		host.paste(text);
		toEnd();
		await new Promise((resolve) => setTimeout(resolve, SUBMIT_MS));
		sending = false;
		if (disposed) return;
		if (asking(status?.agentState)) {
			// A prompt came up in between: this Enter would answer it.
			toast("確認が出ました。文字はターミナルに残っています");
			return choose(false);
		}
		if (overAt || atShell()) {
			toast("Claude Code が終わりました。文字はターミナルに残っています");
			return choose(false);
		}
		host.send("\r");
		// A command of Claude Code's own may open a menu, which only the terminal shows. One that starts the agent stays here.
		// /clear has nothing more to show: the view waits for the new session (see draw).
		if (text.startsWith("/") && !/^\/clear\s*$/.test(text)) {
			setTimeout(() => {
				const now = status?.agentState;
				if (disposed || !shown || (now?.state === "running" && now.since !== before?.since)) return;
				toast("コマンドの続きはターミナルに出ます");
				choose(false);
			}, COMMAND_MS);
		}
		schedule(RUNNING_POLL_MS / 2);
	};

	composer.addEventListener("input", resize);
	composer.addEventListener("keydown", (event) => {
		// The Enter that confirms an IME conversion must not send (see ime.ts).
		if (composing(event) || event.key !== "Enter" || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
		event.preventDefault();
		void sendMessage();
	});

	// ── showing ────────────────────────────────────────

	const draw = () => {
		// After /clear the session is over but Claude Code goes on: the view waits for the next one, rather
		// than leave the person in the terminal with their next message hidden.
		const known = status?.conversation === true || (shown && status?.agent === "claude" && status.process !== null);
		overAt = status?.conversation || !known ? 0 : overAt || Date.now();
		if (!known) {
			chosen = false;
			offered = false;
		} else if (!offered && (chosen || !host.auto() || host.quiet())) {
			// Once per session: after that, the tab keeps what the person chose. (Not quiet: the next status tries again.)
			offered = true;
			chosen ||= host.auto();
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
		stop.hidden = state?.state !== "running";
		const hid = ask.hidden;
		ask.hidden = !asking(state);
		if (!ask.hidden) askText.textContent = (state!.asking && state!.detail) || "Claude Code が入力を待っています";
		// The card takes height from the conversation: keep its end in sight.
		if (shown && hid !== ask.hidden && following) toEnd();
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

	const choose = (talk: boolean) => {
		if (talk && shown) return composer.focus();
		if (talk && !status?.conversation) return void explain();
		chosen = talk;
		draw();
		if (shown) composer.focus();
		else host.focusTerminal();
	};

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
			if (shown) schedule(0);
		},
		setOnScreen(value) {
			if (onScreen === value) return;
			onScreen = value;
			if (value && shown && following) toEnd();
			schedule(0);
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
			heights.disconnect();
			if (timer !== null) clearTimeout(timer);
			finder.close();
		},
	};
}
