// The text editor used by code tabs and by Markdown's source mode: CodeMirror 6
// plus loading, saving (with on-disk conflict detection) and dirty tracking.

import { indentWithTab } from "@codemirror/commands";
import { indentUnit, LanguageDescription, syntaxHighlighting } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { openSearchPanel } from "@codemirror/search";
import { Compartment, EditorSelection, EditorState } from "@codemirror/state";
import { oneDarkHighlightStyle } from "@codemirror/theme-one-dark";
import { EditorView, keymap } from "@codemirror/view";
import { basicSetup } from "codemirror";
import { ConflictError, MissingError } from "../api";
import { bannerParts, h } from "../dom";
import { toast } from "../overlay";
import { baseName } from "../paths";
import { editorSearch } from "./editor-search";
import { indentOf } from "./indent";
import { lineChanges } from "./line-changes";
import { decodeText, errorBox, type ViewerContext } from "./shared";

export interface FileEditor {
	el: HTMLElement;
	/**
	 * Notices about the file on disk (changed, missing, not saved). It starts
	 * inside `el`; a host that hides `el` at times (Markdown's preview) moves it
	 * where it stays visible.
	 */
	banner: HTMLElement;
	readonly dirty: boolean;
	/** The file's text is in the editor. False until the first read, and when the file cannot be shown as text (missing, too large, binary): the editor's place then holds the reason. */
	readonly loaded: boolean;
	text(): string;
	/** Replace the whole buffer as an ordinary (undoable) edit. */
	setText(text: string): void;
	/** (Re)read from disk. Unsaved edits are kept and a banner is shown instead. */
	load(): Promise<void>;
	save(): Promise<void>;
	find(): void;
	focus(): void;
	goToLine(line: number, column?: number, length?: number): void;
	dispose(): void;
}

// One Dark supplies only the syntax colours; the editor chrome uses verTerm's own surfaces.
const chrome = EditorView.theme(
	{
		"&": { height: "100%", backgroundColor: "var(--bg)", color: "var(--text)", fontSize: "calc(var(--font-code) * var(--zoom, 1))" },
		".cm-scroller": { fontFamily: "var(--mono)", lineHeight: "1.6" },
		".cm-gutters": { backgroundColor: "var(--bg)", color: "var(--text-faint)", borderRight: "1px solid var(--border)" },
		".cm-activeLine": { backgroundColor: "var(--tint)" },
		".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--text)" },
		".cm-cursor": { borderLeftColor: "var(--accent)" },
		"&.cm-focused": { outline: "none" },
		"&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": {
			backgroundColor: "color-mix(in srgb, var(--accent) 30%, transparent) !important",
		},
		".cm-panels": { backgroundColor: "transparent", color: "var(--text)" },
		".cm-panels.cm-panels-top": { borderBottom: "0" },
		".cm-searchMatch": { backgroundColor: "color-mix(in srgb, var(--find-match) 62%, transparent)", outline: "none" },
		".cm-searchMatch-selected": { backgroundColor: "color-mix(in srgb, var(--accent) 55%, transparent)" },
		".cm-textfield, .cm-button": { height: "var(--control-height)", border: "1px solid var(--hairline)", borderRadius: "var(--radius-sm)", backgroundImage: "none", backgroundColor: "var(--surface-raised)", color: "var(--text)", fontSize: "var(--font-sm)" },
	},
	{ dark: true },
);

export interface FileEditorHooks {
	/** The buffer was written to disk (by hand or by auto save). */
	onSaved?(): void;
	/** The file changed on disk to other content than the editor last read or wrote (another program, an agent). */
	onDiskChanged?(): void;
}

export function createFileEditor(path: string, ctx: ViewerContext, onChange: () => void, hooks: FileEditorHooks = {}): FileEditor {
	const host = h("div.editor-host");
	const banner = h("div.banner", { hidden: true, role: "alert" });
	const el = h("div.editor", null, banner, host);
	const language = new Compartment();
	let view: EditorView | null = null;
	let savedText = "";
	// The version on disk that `savedText` came from. Saving sends it and the
	// server refuses (409) if the file has changed since, so it may only move
	// forward together with the text it belongs to; never on a mere reload.
	let mtimeMs: number | undefined;
	let dirty = false;
	let autoSave = 0;
	let encoding = "utf-8";
	// How the file on disk differs from the editor's text, put back on saving:
	// the editor keeps every line break as "\n" (CodeMirror splits on "\r\n" too
	// and joins with "\n"), and the decoder drops a byte order mark. Without
	// this, the first save of a Windows file rewrote every line of it.
	let lineBreak: "\n" | "\r\n" = "\n";
	let bom = false;
	let disposed = false;
	let missing = false;
	let saves = 0;

	const setDirty = (next: boolean) => {
		if (dirty === next) return;
		dirty = next;
		onChange();
	};

	const showBanner = (message: string, actions: [string, () => void][]) => {
		// The banner asks the user something: an auto save queued before it must not answer for them.
		clearTimeout(autoSave);
		banner.replaceChildren(...bannerParts(message, actions));
		banner.hidden = false;
	};

	/** Read the file; an element instead when it cannot be shown as text. Changes no state. */
	const readDisk = async (): Promise<{ text: string; mtimeMs: number; encoding: string; lineBreak: "\n" | "\r\n"; bom: boolean } | HTMLElement> => {
		const info = await ctx.files.stat(path);
		if (info.size > ctx.boot.config.preview.maxTextBytes) {
			return h(
				"div.viewer-error",
				null,
				`ファイルが大きすぎます (${(info.size / 1e6).toFixed(1)} MB)。preview.maxTextBytes で上限を変更できます。`,
			);
		}
		const decoded = decodeText(await ctx.files.fileBytes(path));
		if (decoded === null) return h("div.viewer-error", null, "バイナリファイルのため表示できません。");
		// CRLF only when every line break is one: a file that mixes them is saved with "\n", as before.
		const crlf = decoded.text.includes("\r\n") && !/(^|[^\r])\n|\r(?!\n)/.test(decoded.text);
		// The text is always as the editor holds it ("\n" for every break, "\r" alone included), so comparing
		// the two tells an edit or an outside change, not a difference in line breaks.
		return { text: decoded.text.replace(/\r\n?/g, "\n"), mtimeMs: info.mtimeMs, encoding: decoded.encoding, lineBreak: crlf ? "\r\n" : "\n", bom: decoded.bom };
	};

	// Saving always writes UTF-8; say so before the user is surprised by it.
	// Auto save stays off for such a file until it is saved by hand once.
	const showEncodingNotice = () => {
		if (encoding === "utf-8") return;
		const paused = ctx.boot.config.editor.autoSaveDelay === false ? "" : "（自動保存は、一度手で保存するまで止めています）";
		if (encoding === "unknown") {
			// Shown with U+FFFD in place of the bytes that could not be read: saving writes those marks, not the bytes.
			showBanner(`UTF-8、Shift_JIS、EUC-JP のどれとしても読めない部分があり、「\uFFFD」で表示しています。保存すると、その部分の元の内容は失われます${paused}。`, [["閉じる", () => (banner.hidden = true)]]);
			return;
		}
		const name = encoding === "shift_jis" ? "Shift_JIS" : "EUC-JP";
		showBanner(`${name} のファイルとして読み込みました。保存すると UTF-8 に変換されます${paused}。`, [["閉じる", () => (banner.hidden = true)]]);
	};

	/**
	 * The file went missing (deleted, moved or renamed, by the tree or another
	 * program). The text and the version it was based on are kept; it is
	 * written back under this name only when the user asks, and only if
	 * nothing has appeared there meanwhile.
	 */
	const showMissing = () => {
		missing = true;
		showBanner("ディスク上にファイルがありません（削除・移動・名前の変更のどれか）。この名前で保存し直すときは「作り直す」を押してください。", [
			["作り直す", () => void save("recreate")],
		]);
	};

	/** The save in progress, or the last one finished. */
	let saving: Promise<void> = Promise.resolve();
	/**
	 * `check`: only over the version last read or written (refused if it changed or is gone).
	 * `overwrite`: over whatever is on disk. `recreate`: only where nothing is (the file went missing).
	 */
	const save = (how: "check" | "overwrite" | "recreate" = "check"): Promise<void> => {
		// One at a time: a second save sent before the first was answered (auto save, then the shortcut)
		// carried the same old time of the file, and was refused as a change on disk by someone else.
		// Whatever became of the one before: a save that threw must not stop every save after it.
		saving = saving.catch(() => {}).then(() => saveNow(how));
		return saving;
	};
	const saveNow = async (how: "check" | "overwrite" | "recreate") => {
		if (!view) return;
		const text = view.state.doc.toString();
		try {
			const content = (bom ? "\uFEFF" : "") + (lineBreak === "\n" ? text : text.replaceAll("\n", lineBreak));
			const written =
				how === "recreate"
					? await ctx.files.writeNew(path, new Blob([content]))
					: await ctx.files.writeText(path, content, how === "overwrite" ? undefined : mtimeMs);
			mtimeMs = written.mtimeMs;
			savedText = text;
			encoding = "utf-8"; // what was written
			missing = false;
			saves++;
			banner.hidden = true;
			setDirty(view.state.doc.toString() !== savedText);
			hooks.onSaved?.();
		} catch (error) {
			const conflict = error instanceof ConflictError;
			const gone = error instanceof MissingError;
			const reason = conflict ? "ディスク上のファイルが変更されています" : gone ? "ディスク上にファイルがありません" : error instanceof Error ? error.message : String(error);
			if (conflict) {
				showBanner("保存できません。ディスク上のファイルが変更されています。", [
					["上書き保存", () => void save("overwrite")],
					["ディスクの内容を読み込む", () => void load(true)],
				]);
			} else if (gone) {
				showMissing();
			} else {
				// Stays until resolved (a toast would vanish, and auto save would keep failing behind it).
				showBanner(reason, [["もう一度保存", () => void save(how)]]);
			}
			// The banner only shows on the tab itself. When that tab is not in
			// front (an auto save behind another tab), say so where it is seen.
			// The banner also stops auto save, so this is said once, not on every keystroke.
			if (banner.offsetWidth === 0 || document.hidden) toast(`「${baseName(path)}」を保存できませんでした: ${reason}`, "error");
		}
	};

	const mount = (text: string) => {
		const state = EditorState.create({
			doc: text,
			extensions: [
				basicSetup,
				keymap.of([
					indentWithTab,
					{
						key: "Mod-s",
						run: () => {
							void save();
							return true;
						},
					},
				]),
				language.of([]),
				indentUnit.of(indentOf(text, baseName(path))),
				syntaxHighlighting(oneDarkHighlightStyle),
				chrome,
				editorSearch,
				// Prose wraps at the pane's edge; code keeps its lines and scrolls sideways.
				...(/\.(md|markdown|mdx|txt)$/i.test(path) ? [EditorView.lineWrapping] : []),
				EditorView.updateListener.of((update) => {
					if (!update.docChanged) return;
					// Comparing lengths first spares serialising the whole document on most keystrokes.
					setDirty(update.state.doc.length !== savedText.length || update.state.doc.toString() !== savedText);
					// Auto save, unless a banner is asking the user something (a conflict,
					// a failed save, a missing file) or the file would be converted to UTF-8.
					const delay = ctx.boot.config.editor.autoSaveDelay;
					clearTimeout(autoSave);
					if (delay !== false && dirty && banner.hidden && encoding === "utf-8") autoSave = window.setTimeout(() => void save(), delay);
				}),
			],
		});
		view = new EditorView({ state, parent: host });
		// Grammar packages are loaded on demand, by file name.
		LanguageDescription.matchFilename(languages, baseName(path))
			?.load()
			.then((support) => view?.dispatch({ effects: language.reconfigure(support) }))
			.catch(console.error);
	};

	const load = async (discard = false): Promise<void> => {
		const savesBefore = saves;
		try {
			const disk = await readDisk();
			// The tab was closed while reading: an editor mounted now would never be destroyed.
			if (disposed) return;
			// A save finished while reading: what was read may predate it. Read again.
			if (saves !== savesBefore) return load(discard);
			if (disk instanceof HTMLElement) {
				if (view && dirty && !discard) {
					// Keep the edits and the old version (saving is refused and asks first).
					showBanner("ディスク上のファイルが変更され、テキストとして表示できなくなりました（大きすぎるか、バイナリ）。未保存の編集があります。", [
						["ディスクの内容を読み込む", () => void load(true)],
					]);
					return;
				}
				clearTimeout(autoSave);
				view?.destroy();
				view = null;
				banner.hidden = true;
				host.replaceChildren(disk);
				setDirty(false);
				return;
			}
			// Not the first read, and not just a save of ours coming back.
			const changedOnDisk = view !== null && disk.text !== savedText;
			const adopt = () => {
				savedText = disk.text;
				mtimeMs = disk.mtimeMs;
				encoding = disk.encoding;
				lineBreak = disk.lineBreak;
				bom = disk.bom;
			};
			if (!view) {
				host.replaceChildren();
				adopt();
				mount(disk.text);
			} else if (dirty && !discard) {
				if (disk.text === savedText) {
					// Only touched, or back with the same content after going missing:
					// the edits still apply to what is on disk.
					adopt();
					if (missing) banner.hidden = true;
					missing = false;
				} else {
					// The old version is kept, so saving is refused and asks first.
					showBanner("ディスク上のファイルが変更されました。未保存の編集があります。", [
						["ディスクの内容を読み込む", () => void load(true)],
					]);
					hooks.onDiskChanged?.();
				}
				return;
			} else if (disk.text !== view.state.doc.toString()) {
				adopt();
				// Only the lines that differ: with the whole text replaced, the view jumped to the top of the
				// file each time an agent wrote it, and the cursor and the selection lost their lines.
				view.dispatch({ changes: lineChanges(view.state.doc.toString(), disk.text) });
			} else {
				adopt();
			}
			missing = false;
			banner.hidden = true;
			setDirty(false);
			showEncodingNotice();
			if (changedOnDisk) hooks.onDiskChanged?.();
		} catch (error) {
			if (disposed) return;
			if (!view) {
				host.replaceChildren(errorBox(error));
				return;
			}
			// The file was there and now is not (deleted, moved, or renamed).
			showMissing();
		}
	};

	return {
		el,
		banner,
		get dirty() {
			return dirty;
		},
		get loaded() {
			return view !== null;
		},
		text: () => view?.state.doc.toString() ?? "",
		setText(text) {
			view?.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
		},
		load: () => load(),
		save: () => save(),
		find() {
			if (view) openSearchPanel(view);
		},
		focus: () => view?.focus(),
		goToLine(line, column = 0, length = 0) {
			if (!view) return;
			const target = view.state.doc.line(Math.max(1, Math.min(line, view.state.doc.lines)));
			const from = Math.min(target.from + column, target.to);
			view.dispatch({
				selection: EditorSelection.range(from, Math.min(from + length, target.to)),
				effects: EditorView.scrollIntoView(from, { y: "center" }),
			});
			view.focus();
		},
		dispose() {
			disposed = true;
			clearTimeout(autoSave);
			view?.destroy();
		},
	};
}
