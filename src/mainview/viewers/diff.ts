// Read-only unified diff of one file: against HEAD, or within a specific commit.

import { h, iconButton } from "../dom";
import { icons } from "../icons";
import type { TabView } from "../layout";
import { createFindBar } from "../findbar";
import { baseName } from "../paths";
import { createDiffNotes } from "./diff-notes";
import { errorBox, highlight, keepPlace, type ViewerContext } from "./shared";

export const diffKey = (rootId: string, path: string) => `diff:${rootId}:${path}`;
export const commitDiffKey = (rootId: string, commit: string, path: string) => `diff:${rootId}:${commit}:${path}`;

/**
 * At most this many rows are drawn: a diff of a generated file or a lock file
 * can run to hundreds of thousands of lines, and drawing them all at once
 * holds up the whole window.
 */
export const MAX_DIFF_ROWS = 20_000;

/**
 * Only a diff of at most this many lines is coloured as code: each line is parsed on its own, and
 * a diff longer than this is looked through, not read.
 */
const MAX_COLOURED_ROWS = 3000;

/** The highlighter's name for a file's language, from its extension ("" when it has none). */
export const languageOf = (path: string) => /\.([\w+#-]+)$/.exec(path)?.[1]?.toLowerCase() ?? "";

/** One line of a diff, its text coloured as code of `language` ("" leaves it plain). A number of 0 is not known. */
export function diffRow(kind: "add" | "del" | "ctx" | "meta", oldLine: number, newLine: number, text: string, language = ""): HTMLElement {
	const mark = kind === "add" ? "+" : kind === "del" ? "-" : kind === "ctx" ? " " : "";
	return h(
		`div.diff-row.${kind}`,
		null,
		h("span.diff-num", null, kind === "add" || kind === "meta" || !oldLine ? "" : String(oldLine)),
		h("span.diff-num", null, kind === "del" || kind === "meta" || !newLine ? "" : String(newLine)),
		language ? h("span.diff-text", { html: mark + highlight(text, language) }) : h("span.diff-text", null, mark + text),
	);
}

/** The diff as rows; `path` says how to colour them (exported for the smoke test). */
export function renderDiff(diff: string, path = ""): HTMLElement {
	const table = h("div.diff");
	let oldLine = 0;
	let newLine = 0;
	const lines = diff.replace(/\n$/, "").split("\n");
	const language = lines.length <= MAX_COLOURED_ROWS ? languageOf(path) : "";
	for (const [index, line] of lines.entries()) {
		if (index >= MAX_DIFF_ROWS) {
			const left = (lines.length - index).toLocaleString();
			table.append(h("div.diff-row.meta", null, h("span.diff-num"), h("span.diff-num"), h("span.diff-text", null, `…長いため、残りの ${left} 行は表示していません（ファイルを開くと全体を見られます）`)));
			break;
		}
		const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
		if (hunk) {
			oldLine = Number(hunk[1]);
			newLine = Number(hunk[2]);
			table.append(h("div.diff-row.hunk", null, h("span.diff-num"), h("span.diff-num"), h("span.diff-text", null, line)));
			continue;
		}
		// File headers ("diff --git", "index", "---", "+++") before the first hunk.
		if (oldLine === 0 && newLine === 0) continue;
		const kind = line[0] === "+" ? "add" : line[0] === "-" ? "del" : line[0] === "\\" ? "meta" : "ctx";
		table.append(diffRow(kind, oldLine, newLine, kind === "meta" ? line : line.slice(1), language));
		if (kind === "ctx" || kind === "del") oldLine++;
		if (kind === "ctx" || kind === "add") newLine++;
	}
	// No hunk: a binary file, or only its name or mode changed. Say what git said instead of showing nothing.
	if (!table.firstChild) {
		const said = diff.split("\n").filter((line) => /^(Binary files |old mode |new mode |rename from |rename to |similarity index |new file mode |deleted file mode )/.test(line));
		return h("div.viewer-empty", { style: "white-space: pre-line" }, said.length > 0 ? said.join("\n") : "テキストの差分はありません（バイナリー、または名前や権限だけの変更）");
	}
	return table;
}

interface DiffTabSpec {
	path: string;
	title: string;
	heading: string;
	empty: string;
	key: string;
	immutable: boolean;
	/** Short hash, for the diff of a commit (notes sent to an agent name it). */
	commit?: string;
	load(): Promise<string>;
}

function buildDiffTab(spec: DiffTabSpec, ctx: ViewerContext): TabView {
	const body = h("div.viewer-scroll");
	const open = iconButton(icons.file, "ファイルを開く", () => ctx.openFile(spec.path));
	// The watcher re-reads working-tree diffs every few seconds; redraw only when it changed.
	let shown: string | null = null;
	/** What was read last; it waits while a note is being written. */
	let latest: string | null = null;
	const draw = () => {
		if (latest !== shown && latest !== null) {
			shown = latest;
			const next = latest.trim() ? renderDiff(latest, spec.path) : h("div.viewer-empty", null, spec.empty);
			keepPlace(body, () => [...body.querySelectorAll(".diff-text")], () => body.replaceChildren(next));
		}
		notes.place();
	};
	const notes = createDiffNotes({ path: spec.path, commit: spec.commit, body, closed: draw, deliver: ctx.sendToAgent });
	const el = h("div.viewer", null, h("div.viewer-bar", null, h("span.viewer-path", null, spec.heading), ...notes.bar, open), body);
	const find = createFindBar(el, () => body);
	return {
		kind: "diff",
		title: spec.title,
		icon: icons.diff,
		key: spec.key,
		rootId: ctx.files.id,
		state: () => (spec.immutable ? null : { kind: "diff", path: spec.path }),
		// `path` stays unset so the file tree does not select a diff; the
		// watcher re-reads visible diffs periodically instead.
		el,
		find: () => find.open(),
		closeWarning: () => notes.closeWarning(`${baseName(spec.path)} の差分`),
		async reload() {
			if (spec.immutable && shown !== null) return;
			try {
				latest = await spec.load();
				if (!notes.editing() && latest !== shown) draw();
			} catch (error) {
				if (notes.editing()) return;
				shown = latest = null;
				body.replaceChildren(errorBox(error));
				notes.place();
			}
		},
	};
}

export function createDiffTab(path: string, ctx: ViewerContext): TabView {
	return buildDiffTab(
		{
			path,
			title: `${baseName(path)} (diff)`,
			heading: `${path}（HEAD との差分）`,
			empty: "HEAD との差分はありません",
			key: diffKey(ctx.files.id, path),
			immutable: false,
			load: () => ctx.files.gitDiff(path),
		},
		ctx,
	);
}

export function createCommitDiffTab(commit: string, shortHash: string, path: string, ctx: ViewerContext): TabView {
	return buildDiffTab(
		{
			path,
			commit: shortHash,
			title: `${baseName(path)} (${shortHash})`,
			heading: `${path}（${shortHash} の差分）`,
			empty: "このコミットにテキスト差分はありません",
			key: commitDiffKey(ctx.files.id, commit, path),
			immutable: true,
			load: () => ctx.files.gitCommitDiff(commit, path),
		},
		ctx,
	);
}
