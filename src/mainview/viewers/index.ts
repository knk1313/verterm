// File tabs: pick a viewer by file type.

import type { TabView } from "../layout";
import { kindOf } from "../paths";
import { createImageTab } from "./image";
import { createMarkdownTab } from "./markdown";
import { createPdfTab } from "./pdf";
import type { ViewerContext } from "./shared";
import { createTextTab } from "./text";

export { createBrowserTab } from "./browser";
export { commitDiffKey, createCommitDiffTab, createDiffTab, diffKey } from "./diff";
export { fileKey, type ViewerContext } from "./shared";

export function createFileTab(path: string, ctx: ViewerContext): TabView {
	switch (kindOf(path)) {
		case "markdown":
			return createMarkdownTab(path, ctx);
		case "pdf":
			return createPdfTab(path, ctx);
		case "image":
			return createImageTab(path, ctx);
		default:
			return createTextTab(path, ctx);
	}
}
