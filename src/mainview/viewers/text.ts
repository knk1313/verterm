// Editable code / text tab.

import { h } from "../dom";
import { iconFor } from "../icons";
import type { TabView } from "../layout";
import { baseName } from "../paths";
import { createFileEditor } from "./editor";
import { fileKey, type ViewerContext } from "./shared";

export function createTextTab(path: string, ctx: ViewerContext): TabView {
	const editor = createFileEditor(path, ctx, () => {
		view.dirty = editor.dirty;
		ctx.changed(view);
	});
	const el = h("div.viewer", null, h("div.viewer-bar", null, h("span.viewer-path", null, path)), editor.el);
	const view: TabView = {
		kind: "text",
		title: baseName(path),
		icon: iconFor(path),
		path,
		key: fileKey(ctx.files.id, path),
		rootId: ctx.files.id,
		state: () => ({ kind: "file", path }),
		el,
		reload: () => editor.load(),
		save: () => editor.save(),
		find: () => editor.find(),
		focus: () => editor.focus(),
		goToLine: (line, column, length) => editor.goToLine(line, column, length),
		dispose: () => editor.dispose(),
	};
	return view;
}
