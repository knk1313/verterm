// Editable code / text tab.

import { h } from "../dom";
import { iconFor } from "../icons";
import type { TabView } from "../layout";
import { baseName } from "../paths";
import { createFileEditor } from "./editor";
import { fileKey, type ViewerContext } from "./shared";
import { createTexBuild, isTexFile, type TexBuild } from "./tex";

export interface TextTab extends TabView {
	/** For a .tex file: its build (smoke runs read it). */
	tex: TexBuild | null;
	/** Replace the whole buffer as an ordinary (undoable) edit. */
	setText(text: string): void;
}

export function createTextTab(path: string, ctx: ViewerContext): TextTab {
	// A .tex file is built whenever it is saved or changes on disk.
	const build = () => tex?.build();
	const editor = createFileEditor(
		path,
		ctx,
		() => {
			view.dirty = editor.dirty;
			ctx.changed(view);
		},
		isTexFile(path) ? { onSaved: build, onDiskChanged: build } : {},
	);
	const el = h("div.viewer", null, h("div.viewer-bar", null, h("span.viewer-path", null, path)), editor.el);
	const view: TextTab = {
		kind: "text",
		title: baseName(path),
		icon: iconFor(path),
		path,
		key: fileKey(ctx.files.id, path),
		rootId: ctx.files.id,
		state: () => ({ kind: "file", path }),
		el,
		tex: null,
		setText: (text) => editor.setText(text),
		reload: () => editor.load(),
		save: () => editor.save(),
		find: () => editor.find(),
		focus: () => editor.focus(),
		goToLine: (line, column, length) => editor.goToLine(line, column, length),
		dispose: () => {
			tex?.dispose();
			editor.dispose();
		},
	};
	const tex = isTexFile(path) ? createTexBuild(path, view, editor, ctx) : null;
	if (tex) editor.banner.after(tex.banner);
	view.tex = tex;
	return view;
}
