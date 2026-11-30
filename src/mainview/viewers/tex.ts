// Building a .tex tab: on every save (and change on disk) the document is
// built on the server (src/bun/tex.ts), the PDF beside it is reloaded, and
// errors and warnings from the .log go in a banner over the editor.

import type { TexBuildResult, TexIssue, TexTarget } from "../../shared/tex";
import { h } from "../dom";
import type { TabView } from "../layout";
import { toast } from "../overlay";
import { baseName } from "../paths";
import type { FileEditor } from "./editor";
import type { PdfTab } from "./pdf";
import type { ViewerContext } from "./shared";

export const isTexFile = (path: string) => /\.tex$/i.test(path);

/** Issues listed in the banner at most (the rest are in the .log). */
const MAX_LISTED = 50;

/**
 * Builds in progress per PDF tab. Two .tex tabs of one document (a chapter
 * and its `%!TEX root`) may each be waiting for a build of it (the server
 * runs them one after the other): the tab stays held (not reloaded by the
 * watcher, marked as updating) until the last one ends.
 */
const holds = new Map<TabView, number>();
/**
 * PDFs a build made that are not on screen yet, by folder and path: a tab
 * still held by another build, a tab not open yet, or a build whose .tex tab
 * was closed while it ran. The next build of the document to end (whichever
 * it is, and whether or not it succeeds) shows it; a failed build leaves the
 * good PDF on disk, so it is still the one to show.
 */
const unshown = new Set<string>();

function hold(pdf: PdfTab) {
	holds.set(pdf, (holds.get(pdf) ?? 0) + 1);
	pdf.holdReload = true;
	pdf.setUpdating(true);
}

function release(pdf: PdfTab) {
	const left = (holds.get(pdf) ?? 1) - 1;
	if (left > 0) {
		holds.set(pdf, left);
		return;
	}
	holds.delete(pdf);
	pdf.holdReload = false;
	pdf.setUpdating(false);
}

export interface TexBuild {
	/** The banner with the last build's errors or warnings (it sits under the editor's own banner). */
	banner: HTMLElement;
	/** Build now (after a save, or a change on disk). */
	build(): void;
	/** The last build is finished and shown (smoke runs). */
	settled(): Promise<void>;
	dispose(): void;
}

export function createTexBuild(path: string, view: TabView, editor: FileEditor, ctx: ViewerContext): TexBuild {
	const banner = h("div.editor-banner.tex-banner", { hidden: true, role: "status" });
	/** The PDF has been opened beside once already (if it is closed afterwards, it stays closed). */
	let opened = false;
	/** The warnings in the banner, so the same ones are not put up again after every save. */
	let shownWarnings = "";
	let latest = 0;
	let disposed = false;
	let last: Promise<void> = Promise.resolve();

	const pdfTab = (target: TexTarget) => {
		const found = ctx.findFile(target.pdf);
		return found?.kind === "pdf" ? (found as PdfTab) : null;
	};

	const jump = (issue: TexIssue) => {
		if (!issue.file) return;
		if (issue.file === path) {
			if (issue.line) editor.goToLine(issue.line);
			else editor.focus();
		} else {
			ctx.openFile(issue.file, issue.line ?? undefined);
		}
	};

	const issueRow = (issue: TexIssue) => {
		const where = issue.line ? `${issue.file && issue.file !== path ? `${baseName(issue.file)} ` : ""}${issue.line} 行目` : "";
		const text = where ? `${where}: ${issue.message}` : issue.message;
		return issue.file && (issue.line || issue.file !== path)
			? h("li", null, h("button.link.tex-issue", { onClick: () => jump(issue), title: "その行へ移動" }, text))
			: h("li.tex-issue", null, text);
	};

	const list = (issues: TexIssue[]) =>
		h(
			"ul.tex-issues",
			null,
			...issues.slice(0, MAX_LISTED).map(issueRow),
			...(issues.length > MAX_LISTED ? [h("li.tex-issue", null, `ほか ${issues.length - MAX_LISTED} 件（.log を参照）`)] : []),
		);

	const close = () => h("button.link", { onClick: () => (banner.hidden = true) }, "閉じる");

	const showErrors = (errors: TexIssue[]) => {
		shownWarnings = "";
		banner.classList.remove("warnings");
		banner.classList.add("errors");
		banner.setAttribute("role", "alert");
		banner.replaceChildren(h("span.tex-banner-title", null, `組めませんでした（エラー ${errors.length} 件）。PDF は前に組めたものを表示しています。`), close(), list(errors));
		banner.hidden = false;
		// Not seen on the tab (another tab is in front, or the window is hidden): say so where it is.
		if (banner.offsetWidth === 0 || document.hidden) toast(`「${baseName(path)}」を組めませんでした: ${errors[0]!.message.split("\n")[0]}`, "error");
	};

	const showWarnings = (warnings: TexIssue[]) => {
		const key = JSON.stringify(warnings);
		if (warnings.length === 0) {
			shownWarnings = "";
			banner.hidden = true;
			return;
		}
		// The same warnings as last time: leave the banner as it is (closed stays closed).
		if (key === shownWarnings) return;
		shownWarnings = key;
		banner.classList.remove("errors");
		banner.classList.add("warnings");
		banner.setAttribute("role", "status");
		const details = list(warnings);
		details.hidden = true;
		const toggle = h(
			"button.link",
			{
				"aria-expanded": "false",
				onClick: () => {
					details.hidden = !details.hidden;
					toggle.setAttribute("aria-expanded", String(!details.hidden));
					toggle.textContent = details.hidden ? "一覧を開く" : "一覧を閉じる";
				},
			},
			"一覧を開く",
		);
		banner.replaceChildren(h("span.tex-banner-title", null, `警告 ${warnings.length} 件`), toggle, close(), details);
		banner.hidden = false;
	};

	const run = async (mine: number) => {
		let target: TexTarget;
		try {
			target = await ctx.files.texTarget(path);
		} catch (error) {
			if (mine === latest && !disposed) showErrors([{ message: error instanceof Error ? error.message : String(error), file: path, line: null }]);
			return;
		}
		const held = pdfTab(target);
		if (held) hold(held);
		let result: TexBuildResult | null = null;
		let failure: unknown = null;
		try {
			result = await ctx.files.buildTex(path);
		} catch (error) {
			failure = error;
		} finally {
			if (held) {
				// The watcher must not load what the build left behind our back
				// (a failed build's PDF): the tab shows what is decided below.
				held.mtimeMs = (await ctx.files.stat(target.pdf).catch(() => null))?.mtimeMs ?? held.mtimeMs;
				release(held);
			}
		}
		const key = `${ctx.files.id}:${target.pdf}`;
		if (result?.ok) unshown.add(key);
		// Put a good PDF on screen once no build holds its tab, whichever build ends last.
		if (unshown.has(key)) {
			const pdf = pdfTab(target);
			if (pdf && !holds.has(pdf)) {
				unshown.delete(key);
				await pdf.reload?.();
			} else if (!pdf && !opened && !disposed && mine === latest) {
				unshown.delete(key);
				opened = true;
				await ctx.openBesideOf(target.pdf, view).catch((error: unknown) => toast(`PDF を開けませんでした: ${error instanceof Error ? error.message : String(error)}`, "error"));
			}
		}
		// A newer build has been asked for: its result is the one to report.
		if (mine !== latest || disposed) return;
		if (!result) {
			showErrors([{ message: failure instanceof Error ? failure.message : String(failure), file: path, line: null }]);
			return;
		}
		if (!result.ok) {
			showErrors(result.errors);
			return;
		}
		opened = true;
		showWarnings(result.warnings);
	};

	return {
		banner,
		build() {
			if (!ctx.boot.config.tex.build || disposed) return;
			const mine = ++latest;
			last = run(mine).catch(console.error);
		},
		settled: () => last,
		dispose() {
			disposed = true;
		},
	};
}
