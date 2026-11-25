// The text editor used by code tabs and by Markdown's source mode: CodeMirror 6
// plus loading, saving (with on-disk conflict detection) and dirty tracking.

import { indentWithTab } from "@codemirror/commands";
import { LanguageDescription, syntaxHighlighting } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { openSearchPanel } from "@codemirror/search";
import { Compartment, EditorSelection, EditorState } from "@codemirror/state";
import { oneDarkHighlightStyle } from "@codemirror/theme-one-dark";
import { EditorView, keymap } from "@codemirror/view";
import { basicSetup } from "codemirror";
import { ConflictError } from "../api";
import { h } from "../dom";
import { toast } from "../overlay";
import { baseName } from "../paths";
import { decodeText, errorBox, type ViewerContext } from "./shared";

export interface FileEditor {
	el: HTMLElement;
	readonly dirty: boolean;
	/** False when the file could not be shown as text (binary, too large, unreadable). */
	readonly editable: boolean;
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

// One Dark supplies only the syntax colours; the editor chrome uses Green's own surfaces.
const chrome = EditorView.theme(
	{
		"&": { height: "100%", backgroundColor: "var(--bg)", color: "var(--text)", fontSize: "calc(12.5px * var(--zoom, 1))" },
		".cm-scroller": { fontFamily: "var(--mono)", lineHeight: "1.6" },
		".cm-gutters": { backgroundColor: "var(--bg)", color: "#5a5a5a", borderRight: "1px solid var(--border)" },
		".cm-activeLine": { backgroundColor: "rgba(255, 255, 255, 0.035)" },
		".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--text)" },
		".cm-cursor": { borderLeftColor: "var(--accent)" },
		"&.cm-focused": { outline: "none" },
		"&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": {
			backgroundColor: "color-mix(in srgb, var(--accent) 30%, transparent) !important",
		},
		".cm-panels": { backgroundColor: "var(--surface)", color: "var(--text)", borderColor: "var(--border)" },
		".cm-searchMatch": { backgroundColor: "rgba(255, 213, 79, 0.28)", outline: "none" },
		".cm-searchMatch-selected": { backgroundColor: "color-mix(in srgb, var(--accent) 55%, transparent)" },
		".cm-textfield": { backgroundColor: "var(--surface-raised)", border: "1px solid var(--border)" },
		".cm-button": { backgroundImage: "none", backgroundColor: "var(--surface-raised)", border: "1px solid var(--border)" },
	},
	{ dark: true },
);

export function createFileEditor(path: string, ctx: ViewerContext, onChange: () => void): FileEditor {
	const host = h("div.editor-host");
	const banner = h("div.editor-banner", { hidden: true });
	const el = h("div.editor", null, banner, host);
	const language = new Compartment();
	let view: EditorView | null = null;
	let savedText = "";
	let mtimeMs: number | undefined;
	let dirty = false;
	let autoSave = 0;
	let encoding = "utf-8";

	const setDirty = (next: boolean) => {
		if (dirty === next) return;
		dirty = next;
		onChange();
	};

	const showBanner = (message: string, actions: [string, () => void][]) => {
		banner.replaceChildren(
			h("span", null, message),
			...actions.map(([label, run]) => h("button.link", { onClick: run }, label)),
		);
		banner.hidden = false;
	};

	const readDisk = async (): Promise<string | HTMLElement> => {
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
		mtimeMs = info.mtimeMs;
		encoding = decoded.encoding;
		return decoded.text;
	};

	const save = async (force = false) => {
		if (!view) return;
		const text = view.state.doc.toString();
		try {
			const written = await ctx.files.writeText(path, text, force ? undefined : mtimeMs);
			mtimeMs = written.mtimeMs;
			savedText = text;
			banner.hidden = true;
			setDirty(view.state.doc.toString() !== savedText);
		} catch (error) {
			if (error instanceof ConflictError) {
				showBanner("保存できません。ディスク上のファイルが変更されています。", [
					["上書き保存", () => void save(true)],
					["ディスクの内容を読み込む", () => void load(true)],
				]);
			} else {
				toast(error instanceof Error ? error.message : String(error), "error");
			}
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
				syntaxHighlighting(oneDarkHighlightStyle),
				chrome,
				// Prose wraps at the pane's edge; code keeps its lines and scrolls sideways.
				...(/\.(md|markdown|mdx|txt)$/i.test(path) ? [EditorView.lineWrapping] : []),
				EditorView.updateListener.of((update) => {
					if (!update.docChanged) return;
					setDirty(update.state.doc.toString() !== savedText);
					onChange();
					// Auto save, unless the user is being asked to resolve a conflict.
					const delay = ctx.boot.config.editor.autoSaveDelay;
					clearTimeout(autoSave);
					if (delay !== false && dirty && banner.hidden) autoSave = window.setTimeout(() => void save(), delay);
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

	const load = async (discard = false) => {
		try {
			const disk = await readDisk();
			if (typeof disk !== "string") {
				view?.destroy();
				view = null;
				host.replaceChildren(disk);
				return;
			}
			if (!view) {
				host.replaceChildren();
				savedText = disk;
				mount(disk);
			} else if (dirty && !discard) {
				if (disk !== savedText) {
					showBanner("ディスク上のファイルが変更されました。未保存の編集があります。", [
						["ディスクの内容を読み込む", () => void load(true)],
					]);
				}
				return;
			} else if (disk !== view.state.doc.toString()) {
				savedText = disk;
				const head = Math.min(view.state.selection.main.head, disk.length);
				view.dispatch({
					changes: { from: 0, to: view.state.doc.length, insert: disk },
					selection: EditorSelection.cursor(head),
				});
			} else {
				savedText = disk;
			}
			banner.hidden = true;
			setDirty(false);
			if (encoding !== "utf-8") {
				// Saving always writes UTF-8; say so before the user is surprised by it.
				showBanner(`${encoding === "shift_jis" ? "Shift_JIS" : "EUC-JP"} のファイルとして読み込みました。保存すると UTF-8 に変換されます。`, []);
			}
		} catch (error) {
			if (!view) {
				host.replaceChildren(errorBox(error));
				return;
			}
			// The file was there and now is not (deleted, moved, or renamed).
			// Keep the text: saving writes it back.
			mtimeMs = undefined;
			showBanner("ディスク上にファイルがありません（削除または移動されました）。保存すると、この内容で作り直します。", [
				["保存する", () => void save(true)],
			]);
		}
	};

	return {
		el,
		get dirty() {
			return dirty;
		},
		get editable() {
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
			clearTimeout(autoSave);
			view?.destroy();
		},
	};
}
