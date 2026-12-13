// The canvas camera: pan and zoom of the world element inside the viewport.
// Knows nothing about the components or the sample data.
//
//   mouse / trackpad  drag empty space to pan, wheel to pan, Ctrl+wheel or
//                     pinch to zoom around the pointer
//   touch             one finger on empty space pans, two pinch
//   keyboard          (on the focused viewport) arrows pan, + / - zoom,
//                     0 resets, F fits everything
//
// Only the camera is saved, versioned, in localStorage.

export interface CameraState {
	x: number;
	y: number;
	zoom: number;
}

export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 4;
const STORAGE_KEY = "verterm.canvas.camera";
const STORAGE_VERSION = 1;
/** Anything longer than this in storage is not ours. */
const MAX_STORED = 256;
/** How much of the world stays on screen however far it is panned. */
const KEEP_VISIBLE = 80;
const KEY_STEP = 60;
const DEFAULT: CameraState = { x: 48, y: 48, zoom: 1 };

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** Read the saved camera; anything malformed, unknown or unreadable gives null (use the default). */
export function loadCamera(storage: Pick<Storage, "getItem"> | null = safeStorage()): CameraState | null {
	let raw: string | null = null;
	try {
		raw = storage?.getItem(STORAGE_KEY) ?? null;
	} catch {
		return null;
	}
	if (!raw || raw.length > MAX_STORED) return null;
	let data: unknown;
	try {
		data = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!data || typeof data !== "object") return null;
	const record = data as Record<string, unknown>;
	// Version 1 is the only format there has been; anything else starts over.
	if (record.version !== STORAGE_VERSION) return null;
	const { x, y, zoom } = record;
	if (typeof x !== "number" || typeof y !== "number" || typeof zoom !== "number") return null;
	if (![x, y, zoom].every(Number.isFinite) || zoom < MIN_ZOOM || zoom > MAX_ZOOM) return null;
	return { x, y, zoom };
}

export function saveCamera(state: CameraState, storage: Pick<Storage, "setItem"> | null = safeStorage()) {
	try {
		storage?.setItem(STORAGE_KEY, JSON.stringify({ version: STORAGE_VERSION, x: Math.round(state.x), y: Math.round(state.y), zoom: Number(state.zoom.toFixed(4)) }));
	} catch {
		// storage full or unavailable: the camera just is not remembered
	}
}

function safeStorage(): Storage | null {
	try {
		return window.localStorage;
	} catch {
		return null;
	}
}

export interface Camera {
	readonly state: CameraState;
	/** Show every group, centred. Never moves the groups themselves. */
	fit(): void;
	/** Back to 100% at the top left. Only the camera: previews keep their state. */
	reset(): void;
	/** Zoom by a factor around the viewport's centre. */
	zoomBy(factor: number): void;
	/** Bring a world element into view (a link to a group). */
	reveal(el: HTMLElement): void;
	onChange(listener: (state: CameraState) => void): void;
	destroy(): void;
}

/**
 * @param viewport the clipped, focusable area that receives the gestures
 * @param surface  the empty background inside it: ordinary panning starts only there
 * @param world    the transformed element holding the groups
 * @param isPreview whether an element belongs to a preview (wheel scrolling stays native there)
 */
export function createCamera(viewport: HTMLElement, surface: HTMLElement, world: HTMLElement, isPreview: (el: Element) => boolean): Camera {
	const saved = loadCamera();
	const state: CameraState = { ...(saved ?? DEFAULT) };
	const listeners: ((state: CameraState) => void)[] = [];
	const cleanups: (() => void)[] = [];
	const on = (target: EventTarget, type: string, handler: (event: never) => void, options?: AddEventListenerOptions) => {
		target.addEventListener(type, handler as EventListener, options);
		cleanups.push(() => target.removeEventListener(type, handler as EventListener, options));
	};

	// ── Applying ───────────────────────────────────────
	let frame = 0;
	let saveTimer: ReturnType<typeof setTimeout> | undefined;
	/** The camera as last drawn (`state` may be ahead of it until the next frame). */
	const drawn: CameraState = { ...state };
	const apply = () => {
		frame = 0;
		Object.assign(drawn, state);
		world.style.transform = `translate(${state.x}px, ${state.y}px) scale(${state.zoom})`;
		for (const listener of listeners) listener(state);
	};
	/** Keep the numbers valid and some of the world on screen; draw on the next frame. */
	const commit = () => {
		state.zoom = clamp(Number.isFinite(state.zoom) ? state.zoom : 1, MIN_ZOOM, MAX_ZOOM);
		const width = world.offsetWidth * state.zoom;
		const height = world.offsetHeight * state.zoom;
		const view = viewport.getBoundingClientRect();
		// Not laid out (yet): nothing to keep on screen.
		const laidOut = width > 0 && height > 0 && view.width > 0 && view.height > 0;
		if (laidOut) state.x = clamp(Number.isFinite(state.x) ? state.x : 0, KEEP_VISIBLE - width, view.width - KEEP_VISIBLE);
		if (laidOut) state.y = clamp(Number.isFinite(state.y) ? state.y : 0, KEEP_VISIBLE - height, view.height - KEEP_VISIBLE);
		if (!frame) frame = requestAnimationFrame(apply);
		clearTimeout(saveTimer);
		saveTimer = setTimeout(() => saveCamera(state), 300);
	};
	const zoomAt = (factor: number, clientX: number, clientY: number) => {
		const view = viewport.getBoundingClientRect();
		const px = clientX - view.left;
		const py = clientY - view.top;
		const next = clamp(state.zoom * factor, MIN_ZOOM, MAX_ZOOM);
		const ratio = next / state.zoom;
		state.x = px - (px - state.x) * ratio;
		state.y = py - (py - state.y) * ratio;
		state.zoom = next;
		commit();
	};
	const panBy = (dx: number, dy: number) => {
		state.x += dx;
		state.y += dy;
		commit();
	};

	// ── Pointer: pan and pinch from empty space ─────────
	const pointers = new Map<number, { x: number; y: number }>();
	let gesture: { x: number; y: number; distance: number } | null = null;
	const centre = () => {
		const points = [...pointers.values()];
		const x = points.reduce((sum, point) => sum + point.x, 0) / points.length;
		const y = points.reduce((sum, point) => sum + point.y, 0) / points.length;
		const distance = points.length >= 2 ? Math.hypot(points[0]!.x - points[1]!.x, points[0]!.y - points[1]!.y) : 0;
		return { x, y, distance };
	};
	/** Start over from where the pointers are now (a finger came or went). */
	const rebase = () => {
		gesture = pointers.size > 0 ? centre() : null;
		viewport.classList.toggle("panning", pointers.size > 0);
	};
	const release = (id: number) => {
		if (!pointers.delete(id)) return;
		if (surface.hasPointerCapture(id)) surface.releasePointerCapture(id);
		rebase();
	};
	const releaseAll = () => {
		for (const id of [...pointers.keys()]) release(id);
	};
	on(surface, "pointerdown", (event: PointerEvent) => {
		if (event.pointerType === "mouse" && event.button !== 0 && event.button !== 1) return;
		event.preventDefault(); // no text selection while dragging
		viewport.focus({ preventScroll: true });
		surface.setPointerCapture(event.pointerId);
		pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
		rebase();
	});
	on(surface, "pointermove", (event: PointerEvent) => {
		const point = pointers.get(event.pointerId);
		if (!point || !gesture) return;
		point.x = event.clientX;
		point.y = event.clientY;
		const now = centre();
		state.x += now.x - gesture.x;
		state.y += now.y - gesture.y;
		if (pointers.size >= 2 && gesture.distance > 0 && now.distance > 0) {
			zoomAt(now.distance / gesture.distance, now.x, now.y);
		} else {
			commit();
		}
		gesture = now;
	});
	on(surface, "pointerup", (event: PointerEvent) => release(event.pointerId));
	on(surface, "pointercancel", (event: PointerEvent) => release(event.pointerId));
	on(surface, "lostpointercapture", (event: PointerEvent) => release(event.pointerId));
	on(window, "blur", releaseAll);
	on(document, "visibilitychange", () => {
		if (document.hidden) releaseAll();
	});

	// ── Wheel: pan, or zoom with Ctrl / a pinch ─────────
	/** Can something between `target` and its preview still scroll this way? Then the wheel is the preview's. */
	const previewScrolls = (target: Element | null, dx: number, dy: number): boolean => {
		for (let el = target; el && el !== world; el = el.parentElement) {
			if (!isPreview(el)) return false;
			const style = getComputedStyle(el);
			const canY = /(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight;
			const canX = /(auto|scroll)/.test(style.overflowX) && el.scrollWidth > el.clientWidth;
			if (canY && ((dy > 0 && el.scrollTop + el.clientHeight < el.scrollHeight - 1) || (dy < 0 && el.scrollTop > 0))) return true;
			if (canX && ((dx > 0 && el.scrollLeft + el.clientWidth < el.scrollWidth - 1) || (dx < 0 && el.scrollLeft > 0))) return true;
		}
		return false;
	};
	on(
		viewport,
		"wheel",
		(event: WheelEvent) => {
			const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? viewport.clientHeight : 1;
			const dx = event.deltaX * unit;
			const dy = event.deltaY * unit;
			if (event.ctrlKey) {
				event.preventDefault();
				zoomAt(Math.exp(-dy * 0.01), event.clientX, event.clientY);
				return;
			}
			if (previewScrolls(event.target as Element, dx, dy)) return;
			event.preventDefault();
			// Shift turns a mouse wheel sideways.
			if (event.shiftKey && dx === 0) panBy(-dy, 0);
			else panBy(-dx, -dy);
		},
		{ passive: false },
	);
	// Safari's trackpad pinch arrives as gesture events, not as Ctrl+wheel.
	let gestureScale = 1;
	on(viewport, "gesturestart", (event: Event & { scale?: number }) => {
		event.preventDefault();
		gestureScale = event.scale ?? 1;
	});
	on(viewport, "gesturechange", (event: Event & { scale?: number; clientX?: number; clientY?: number }) => {
		event.preventDefault();
		const scale = event.scale ?? 1;
		const view = viewport.getBoundingClientRect();
		zoomAt(scale / gestureScale, event.clientX ?? view.left + view.width / 2, event.clientY ?? view.top + view.height / 2);
		gestureScale = scale;
	});

	// ── Keyboard: only on the viewport itself ───────────
	const zoomCentre = (factor: number) => {
		const view = viewport.getBoundingClientRect();
		zoomAt(factor, view.left + view.width / 2, view.top + view.height / 2);
	};
	on(viewport, "keydown", (event: KeyboardEvent) => {
		if (event.target !== viewport || event.metaKey || event.ctrlKey || event.altKey) return;
		const step = event.shiftKey ? KEY_STEP * 4 : KEY_STEP;
		const moves: Record<string, [number, number]> = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
		const move = moves[event.key];
		if (move) panBy(...move);
		else if (event.key === "+" || event.key === "=" || event.key === ";") zoomCentre(1.2);
		else if (event.key === "-") zoomCentre(1 / 1.2);
		else if (event.key === "0") camera.reset();
		else if (event.key === "f" || event.key === "F") camera.fit();
		else return;
		event.preventDefault();
	});

	// ── Keyboard focus outside the view: move to it ─────
	const MARGIN = 32;
	const show = (drawnRect: DOMRect) => {
		const view = viewport.getBoundingClientRect();
		// Where the element will be once the camera's pending move is drawn.
		const toWorld = (x: number, y: number) => [(x - view.left - drawn.x) / drawn.zoom, (y - view.top - drawn.y) / drawn.zoom] as const;
		const [left, top] = toWorld(drawnRect.left, drawnRect.top);
		const [right, bottom] = toWorld(drawnRect.right, drawnRect.bottom);
		const rect = {
			left: view.left + state.x + left * state.zoom,
			top: view.top + state.y + top * state.zoom,
			right: view.left + state.x + right * state.zoom,
			bottom: view.top + state.y + bottom * state.zoom,
			width: (right - left) * state.zoom,
			height: (bottom - top) * state.zoom,
		};
		// Already on screen (a click, or focus that stayed in view): the camera stays.
		if (rect.left >= view.left && rect.right <= view.right && rect.top >= view.top && rect.bottom <= view.bottom) return;
		let dx = 0;
		let dy = 0;
		if (rect.width + 2 * MARGIN > view.width || rect.left < view.left + MARGIN) dx = view.left + MARGIN - rect.left;
		else if (rect.right > view.right - MARGIN) dx = view.right - MARGIN - rect.right;
		if (rect.height + 2 * MARGIN > view.height || rect.top < view.top + MARGIN) dy = view.top + MARGIN - rect.top;
		else if (rect.bottom > view.bottom - MARGIN) dy = view.bottom - MARGIN - rect.bottom;
		if (dx || dy) panBy(dx, dy);
	};
	on(world, "focusin", (event: FocusEvent) => {
		show((event.target as HTMLElement).getBoundingClientRect());
	});
	// A focused element in a clipped box can still scroll it: the camera alone moves the world.
	on(viewport, "scroll", () => {
		viewport.scrollTop = 0;
		viewport.scrollLeft = 0;
	});

	// The viewport changed size: keep the world reachable (the groups do not move).
	const resize = new ResizeObserver(() => commit());
	resize.observe(viewport);
	cleanups.push(() => resize.disconnect());

	/** The groups' own boxes (title, border and padding included), in world units, untouched by the zoom. */
	const contentBox = () => {
		const boxes = [...world.children].filter((el): el is HTMLElement => el instanceof HTMLElement && el.offsetWidth > 0 && el.offsetHeight > 0);
		if (boxes.length === 0) return null;
		const left = Math.min(...boxes.map((el) => el.offsetLeft));
		const top = Math.min(...boxes.map((el) => el.offsetTop));
		const right = Math.max(...boxes.map((el) => el.offsetLeft + el.offsetWidth));
		const bottom = Math.max(...boxes.map((el) => el.offsetTop + el.offsetHeight));
		return { left, top, width: right - left, height: bottom - top };
	};

	const camera: Camera = {
		state,
		fit() {
			const view = viewport.getBoundingClientRect();
			const box = contentBox();
			if (!box || !view.width || !view.height) return;
			const pad = 48;
			state.zoom = clamp(Math.min((view.width - 2 * pad) / box.width, (view.height - 2 * pad) / box.height), MIN_ZOOM, MAX_ZOOM);
			state.x = (view.width - box.width * state.zoom) / 2 - box.left * state.zoom;
			state.y = (view.height - box.height * state.zoom) / 2 - box.top * state.zoom;
			commit();
		},
		reset() {
			Object.assign(state, DEFAULT);
			commit();
		},
		zoomBy: zoomCentre,
		reveal(el) {
			const view = viewport.getBoundingClientRect();
			const rect = el.getBoundingClientRect();
			state.x += view.left + 48 - rect.left;
			state.y += view.top + 48 - rect.top;
			commit();
		},
		onChange(listener) {
			listeners.push(listener);
		},
		destroy() {
			releaseAll();
			for (const cleanup of cleanups.splice(0)) cleanup();
			cancelAnimationFrame(frame);
			frame = 0;
			clearTimeout(saveTimer);
			listeners.length = 0;
		},
	};
	commit();
	return camera;
}

/** Whether the camera was restored from storage (if not, the page fits once the layout settles). */
export const hasSavedCamera = () => loadCamera() !== null;
