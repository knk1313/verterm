// PDF pages rendered lazily with pdf.js (worker, CMaps and fonts are bundled
// under vendor/pdfjs, see electrobun.config.ts). Each page gets a canvas plus
// a transparent text layer, which is what makes selection and find work.

import * as pdfjs from "pdfjs-dist";
import { h, iconButton } from "../dom";
import { createFindBar, type FindBar } from "../findbar";
import { iconFor, icons } from "../icons";
import type { TabView } from "../layout";
import { baseName } from "../paths";
import { errorBox, fileKey, type ViewerContext } from "./shared";

/** Pages drawn at the same time. More just makes all of them finish later. */
const RENDER_CONCURRENCY = 2;
/** Largest canvas per page, in pixels. Beyond this the page is drawn softer instead of using more memory. */
const MAX_CANVAS_PIXELS = 16_000_000;

const vendor = (path: string) => new URL(`vendor/pdfjs/${path}`, location.href).href;
pdfjs.GlobalWorkerOptions.workerSrc = vendor("pdf.worker.min.mjs");

export interface PdfPaint {
	pages: number;
	/** Share of sampled pixels that are opaque paper (near white). */
	paper: number;
	/** Share of sampled pixels that are opaque and clearly not white (text, graphics). */
	ink: number;
}

export interface PdfTab extends TabView {
	/** Resolves once page 1 is painted; used by the smoke test. */
	firstPage: Promise<PdfPaint>;
	finder: FindBar;
	goToPage(page: number): void;
	currentPage(): number;
	/** Show over the pages that a newer version is being made (the one shown may be out of date). */
	setUpdating(updating: boolean): void;
}

/**
 * Sample a rendered page. A canvas nothing was drawn on is fully transparent,
 * so it scores paper = 0 and ink = 0 and cannot be mistaken for a real page.
 */
export function inspectCanvas(canvas: HTMLCanvasElement): { paper: number; ink: number } {
	const context = canvas.getContext("2d");
	if (!context) return { paper: 0, ink: 0 };
	const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
	let paper = 0;
	let ink = 0;
	let total = 0;
	for (let i = 0; i < data.length; i += 4 * 13) {
		total++;
		if (data[i + 3]! < 250) continue;
		if (data[i]! > 235 && data[i + 1]! > 235 && data[i + 2]! > 235) paper++;
		else ink++;
	}
	return { paper: paper / total, ink: ink / total };
}

export function createPdfTab(path: string, ctx: ViewerContext): PdfTab {
	const scroller = h("div.viewer-scroll.pdf-view");
	const pageInput = h("input.field.page-input", { type: "text", inputmode: "numeric", title: "ページへ移動" });
	const pageTotal = h("span.pdf-info");
	const zoomInfo = h("span.pdf-info");
	let zoom: number | "fit" = "fit";
	let doc: pdfjs.PDFDocumentProxy | null = null;
	let task: pdfjs.PDFDocumentLoadingTask | null = null;
	let base = { width: 612, height: 792 };
	let generation = 0;
	/** Counts reload() calls, and whether the tab was closed (see reload). */
	let reloads = 0;
	let disposed = false;
	let observer: IntersectionObserver | null = null;
	let laidOutWidth = 0;
	let slots: HTMLElement[] = [];
	/** Where the view was when reading the file failed and its pages made way for the error: the next read that works goes back there. */
	let left: ReturnType<typeof viewAnchor> | null = null;
	let resolveFirst!: (value: PdfPaint) => void;
	let rejectFirst!: (error: unknown) => void;
	const firstPage = new Promise<PdfPaint>((resolve, reject) => {
		resolveFirst = resolve;
		rejectFirst = reject;
	});
	firstPage.catch(() => {});
	let firstPainted = false;

	const scale = () => (zoom === "fit" ? Math.max(0.2, (scroller.clientWidth - 32) / base.width) : zoom);

	// Text extraction in progress, per page: find runs it for every page, and
	// typing again before it finishes must not start the same work twice.
	const textJobs = new Map<HTMLElement, Promise<void>>();

	/** Build the selectable text layer of a page (independent of its canvas). */
	const renderText = (slot: HTMLElement, pageNumber: number, mine: number): Promise<void> => {
		const running = textJobs.get(slot);
		if (running) return running;
		const job = buildText(slot, pageNumber, mine).finally(() => {
			if (textJobs.get(slot) === job) textJobs.delete(slot);
		});
		textJobs.set(slot, job);
		return job;
	};

	const buildText = async (slot: HTMLElement, pageNumber: number, mine: number) => {
		if (!doc || slot.querySelector(".textLayer")) return;
		const page = await doc.getPage(pageNumber);
		const viewport = page.getViewport({ scale: scale() });
		const container = h("div.textLayer");
		await new pdfjs.TextLayer({ textContentSource: page.streamTextContent(), container, viewport }).render();
		if (mine !== generation || slot.querySelector(".textLayer")) return;
		slot.style.setProperty("--total-scale-factor", String(viewport.scale));
		slot.append(container);
	};

	const renderPage = async (slot: HTMLElement, pageNumber: number, mine: number) => {
		if (!doc) return;
		const page = await doc.getPage(pageNumber);
		if (mine !== generation) return;
		const viewport = page.getViewport({ scale: scale() });
		const ratio = Math.min(
			window.devicePixelRatio || 1,
			Math.sqrt(MAX_CANVAS_PIXELS / (viewport.width * viewport.height)),
		);
		const canvas = h("canvas");
		canvas.width = Math.floor(viewport.width * ratio);
		canvas.height = Math.floor(viewport.height * ratio);
		slot.style.width = `${viewport.width}px`;
		slot.style.height = `${viewport.height}px`;
		await page.render({
			canvas,
			viewport,
			transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0],
		}).promise;
		if (mine !== generation) return;
		// Once: the promise takes only the first answer, and reading the canvas back (inspectCanvas copies
		// every pixel, up to MAX_CANVAS_PIXELS) on each zoom, resize and reload cost time and memory for nothing.
		if (pageNumber === 1 && !firstPainted) {
			firstPainted = true;
			resolveFirst({ pages: doc.numPages, ...inspectCanvas(canvas) });
		}
		// Scrolled away while drawing: drop the canvas (it is drawn again on return).
		if (!near.has(slot)) return;
		slot.querySelector("canvas")?.remove();
		slot.prepend(canvas);
		await renderText(slot, pageNumber, mine);
	};

	const currentPage = () => {
		// The page occupying the middle of the viewport.
		const middle = scroller.scrollTop + scroller.clientHeight / 2;
		const index = slots.findIndex((slot) => slot.offsetTop + slot.offsetHeight >= middle);
		return (index < 0 ? slots.length - 1 : index) + 1;
	};

	const showPosition = () => {
		if (!doc) return;
		if (document.activeElement !== pageInput) pageInput.value = String(currentPage());
		pageTotal.textContent = `/ ${doc.numPages}`;
		zoomInfo.textContent = `${Math.round(scale() * 100)}%`;
	};

	/**
	 * Where the middle of the view is: which page, how far down it (0..1), and
	 * how far across the pages. Kept through a re-layout (zoom, reload), so the
	 * same spot stays in the middle even when page sizes change.
	 */
	const viewAnchor = () => {
		const middle = scroller.scrollTop + scroller.clientHeight / 2;
		const index = Math.max(0, currentPage() - 1);
		const slot = slots[index];
		const down = slot && slot.offsetHeight > 0 ? (middle - slot.offsetTop) / slot.offsetHeight : 0;
		const across = scroller.scrollWidth > 0 ? (scroller.scrollLeft + scroller.clientWidth / 2) / scroller.scrollWidth : 0.5;
		// Not clamped to 0..1: the middle may be in the gap between two pages, and stays there.
		return { index, down, across };
	};

	const restoreAnchor = (anchor: ReturnType<typeof viewAnchor>) => {
		const slot = slots[Math.min(anchor.index, slots.length - 1)];
		if (!slot) return;
		scroller.scrollTop = slot.offsetTop + anchor.down * slot.offsetHeight - scroller.clientHeight / 2;
		scroller.scrollLeft = anchor.across * scroller.scrollWidth - scroller.clientWidth / 2;
	};

	const goToPage = (page: number) => {
		const slot = slots[Math.max(1, Math.min(page, slots.length)) - 1];
		if (slot) scroller.scrollTop = slot.offsetTop - 12;
	};

	// Pages near the viewport, waiting to be drawn. Scrolling quickly through a
	// long document adds and removes pages faster than they can be drawn, so
	// drawing is queued and a page that has scrolled away again is skipped.
	const wanted = new Set<HTMLElement>();
	// Pages within reach of the viewport. Only these keep a canvas: a long
	// document would otherwise hold one bitmap per page it has ever shown.
	const near = new Set<HTMLElement>();
	let rendering = 0;
	const pump = (mine: number) => {
		while (rendering < RENDER_CONCURRENCY && wanted.size > 0) {
			// Newest request first: that is where the user is looking now.
			const slot = [...wanted].pop()!;
			wanted.delete(slot);
			if (slot.dataset.rendered === String(mine)) continue;
			slot.dataset.rendered = String(mine);
			rendering++;
			renderPage(slot, Number(slot.dataset.page), mine)
				.catch((error) => {
					if (mine !== generation) return;
					slot.replaceChildren(errorBox(error));
					if (slot.dataset.page === "1") rejectFirst(error);
				})
				.finally(() => {
					rendering--;
					pump(generation);
				});
		}
	};

	/** (Re)build one placeholder per page and render those scrolled into view. */
	const layout = () => {
		if (!doc || scroller.clientWidth === 0) return;
		const mine = ++generation;
		const anchor = left ?? (slots.length ? viewAnchor() : null);
		left = null;
		laidOutWidth = scroller.clientWidth;
		observer?.disconnect();
		wanted.clear();
		near.clear();
		textJobs.clear();
		const current = scale();
		observer = new IntersectionObserver(
			(entries) => {
				for (const entry of entries) {
					const slot = entry.target as HTMLElement;
					if (entry.isIntersecting) {
						near.add(slot);
						wanted.add(slot);
					} else {
						near.delete(slot);
						wanted.delete(slot);
						// Release the bitmap; the slot keeps its size (scroll position)
						// and its text layer (find).
						slot.querySelector("canvas")?.remove();
						// ...and, for a page that was drawn, what pdf.js keeps of it (its drawing commands and decoded
						// images, for as long as the document is open otherwise). While the page is still being
						// drawn cleanup() does nothing; the pages never drawn are not even asked for.
						if (slot.dataset.rendered !== undefined) {
							void doc
								?.getPage(Number(slot.dataset.page))
								.then((page) => page.cleanup())
								.catch(() => {});
						}
						delete slot.dataset.rendered;
					}
				}
				pump(mine);
			},
			{ root: scroller, rootMargin: "600px 0px" },
		);
		slots = Array.from({ length: doc.numPages }, (_, index) => {
			const slot = h("div.pdf-page", { "data-page": index + 1 });
			slot.style.width = `${base.width * current}px`;
			slot.style.height = `${base.height * current}px`;
			return slot;
		});
		scroller.replaceChildren(...slots);
		if (anchor) restoreAnchor(anchor);
		else goToPage(1);
		for (const slot of slots) observer.observe(slot);
		showPosition();
	};

	const step = (factor: number) => {
		zoom = Math.min(5, Math.max(0.2, scale() * factor));
		layout();
	};

	let resizeTimer = 0;
	const resizeObserver = new ResizeObserver(() => {
		if (scroller.clientWidth === 0 || scroller.clientWidth === laidOutWidth) return;
		if (zoom !== "fit" && laidOutWidth !== 0) return;
		clearTimeout(resizeTimer);
		resizeTimer = window.setTimeout(layout, 120);
	});
	resizeObserver.observe(scroller);
	scroller.addEventListener("scroll", showPosition, { passive: true });
	pageInput.addEventListener("keydown", (event) => {
		if (event.key !== "Enter") return;
		const page = Number.parseInt(pageInput.value, 10);
		if (Number.isFinite(page)) goToPage(page);
		pageInput.blur();
	});

	const el = h(
		"div.viewer",
		null,
		h(
			"div.viewer-bar",
			null,
			h("span.viewer-path", null, path),
			pageInput,
			pageTotal,
			zoomInfo,
			iconButton(icons.minus, "縮小", () => step(1 / 1.2)),
			iconButton(icons.plus, "拡大", () => step(1.2)),
			iconButton(icons.fit, "幅に合わせる", () => {
				zoom = "fit";
				layout();
			}),
		),
		scroller,
	);
	const updating = h("div.pdf-updating", { hidden: true, role: "status" }, "更新中…");
	el.append(updating);

	// Find needs the text of every page, not just the ones scrolled into view.
	const finder = createFindBar(el, () => scroller, {
		async prepare() {
			const mine = generation;
			await Promise.all(slots.map((slot, index) => renderText(slot, index + 1, mine).catch(() => {})));
		},
	});

	return {
		kind: "pdf",
		title: baseName(path),
		icon: iconFor(path),
		path,
		key: fileKey(ctx.files.id, path),
		rootId: ctx.files.id,
		state: () => ({ kind: "file", path }),
		el,
		firstPage,
		finder,
		goToPage,
		currentPage,
		setUpdating(on) {
			updating.hidden = !on;
		},
		find: () => finder.open(),
		zoom(direction) {
			if (direction === 0) {
				zoom = "fit";
				layout();
			} else {
				step(direction > 0 ? 1.2 : 1 / 1.2);
			}
		},
		onShow: () => {
			if (doc && laidOutWidth === 0) layout();
		},
		async reload() {
			// Only the newest reload shows its result, and none after the tab closed. Each
			// gives back the document it loaded, or the one it replaces (pdf.js keeps a
			// document in its worker until it is destroyed): `task` is always the one shown.
			const mine = ++reloads;
			const current = () => !disposed && mine === reloads;
			let loading: pdfjs.PDFDocumentLoadingTask | null = null;
			try {
				const data = await ctx.files.fileBytes(path);
				if (!current()) return;
				loading = pdfjs.getDocument({
					data,
					cMapUrl: vendor("cmaps/"),
					cMapPacked: true,
					standardFontDataUrl: vendor("standard_fonts/"),
					wasmUrl: vendor("wasm/"),
				});
				const loaded = await loading.promise;
				const first = await loaded.getPage(1);
				if (!current()) {
					loading.destroy().catch(() => {});
					return;
				}
				const previous = task;
				task = loading;
				doc = loaded;
				previous?.destroy().catch(() => {});
				const viewport = first.getViewport({ scale: 1 });
				base = { width: viewport.width, height: viewport.height };
				laidOutWidth = 0;
				layout();
			} catch (error) {
				// Never shown: give it back, whether it failed or was replaced.
				if (loading !== task) loading?.destroy().catch(() => {});
				// A reload that was replaced or closed has nothing to report.
				if (!current()) return;
				// A file still being written (LaTeX run in a terminal). Read before the pages go: off the
				// page they have no place, and the view came back at the last one. A second failure finds them gone.
				if (slots[0]?.offsetHeight) left = viewAnchor();
				scroller.replaceChildren(errorBox(error));
				rejectFirst(error);
			}
		},
		dispose() {
			disposed = true;
			generation++;
			observer?.disconnect();
			resizeObserver.disconnect();
			task?.destroy().catch(() => {});
		},
	};
}
