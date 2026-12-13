// The component canvas: lays the groups out on a pannable, zoomable world and
// wires the camera controls. The components come from src/mainview unchanged.

import verterm from "../verterm.config";
import { THEMES } from "../src/shared/themes";
import { h, iconButton } from "../src/mainview/dom";
import { icons } from "../src/mainview/icons";
import { applyTheme } from "../src/mainview/theme";
import { toast } from "../src/mainview/overlay";
import { createCamera, hasSavedCamera } from "./camera";
import { GROUPS, type Group } from "./groups";

// ── Theme: the app's own presets, through its own API ──
function setTheme(id: string) {
	const preset = THEMES.find((theme) => theme.id === id) ?? THEMES[0]!;
	const config = structuredClone(verterm);
	config.theme = structuredClone(preset.colors);
	applyTheme(config);
}
setTheme(verterm.theme.preset);

// ── Groups ─────────────────────────────────────────
function renderGroup(group: Group): HTMLElement {
	const frame = h("div.cv-group-frame", { style: `--cv-columns: ${group.columns}` });
	for (const example of group.examples) {
		const log = h("div.cv-slot-log", { "aria-live": "polite" });
		const preview = h("div.cv-slot-preview");
		try {
			preview.append(example.render({ log: (text) => (log.textContent = text) }));
		} catch (error) {
			console.error(`canvas: ${group.id} / ${example.label}`, error);
			preview.append(h("div.cv-slot-log", null, `表示できません: ${error instanceof Error ? error.message : String(error)}`));
		}
		frame.append(h("div.cv-slot", { "data-example": example.label }, h("div.cv-slot-label", null, example.label), preview, log));
	}
	return h(`section.cv-group${group.wide ? ".wide" : ""}`, { id: `group-${group.id}`, "aria-labelledby": `group-${group.id}-title` }, h("h2.cv-group-title", { id: `group-${group.id}-title` }, group.title), frame);
}

const surface = h("div.cv-surface");
const world = h("div.cv-world", null, ...GROUPS.map(renderGroup));
const viewport = h("div.cv-viewport", { tabindex: "0", "aria-label": "部品のキャンバス（矢印で移動、+ と - で拡大縮小、0 で元に戻す、F で全体）" }, surface, world);


document.body.prepend(viewport);
const camera = createCamera(viewport, surface, world, (el) => el.closest(".cv-slot-preview") !== null);

// ── Toolbar ────────────────────────────────────────
const themeSelect = h("select", { "aria-label": "テーマ" }, ...THEMES.map((theme) => h("option", { value: theme.id }, theme.name)));
themeSelect.value = verterm.theme.preset;
themeSelect.addEventListener("change", () => setTheme(themeSelect.value));
const zoomLabel = h("span.cv-zoom", { "aria-live": "off" });
const toolbar = h(
	"div.cv-toolbar",
	{ role: "toolbar", "aria-label": "キャンバスの操作" },
	themeSelect,
	iconButton(icons.minus, "縮小", () => camera.zoomBy(1 / 1.2), { attrs: { "aria-label": "縮小" } }),
	zoomLabel,
	iconButton(icons.plus, "拡大", () => camera.zoomBy(1.2), { attrs: { "aria-label": "拡大" } }),
	iconButton(icons.fit, "全体を表示", () => camera.fit(), { attrs: { "aria-label": "全体を表示" } }),
	iconButton(icons.refresh, "表示を元に戻す（100%）", () => camera.reset(), { attrs: { "aria-label": "表示を元に戻す" } }),
);
camera.onChange((state) => (zoomLabel.textContent = `${Math.round(state.zoom * 100)}%`));

viewport.after(toolbar);

// ── Links: a group moves the camera; nothing leaves the canvas ──
document.addEventListener(
	"click",
	(event) => {
		const link = (event.target as Element | null)?.closest?.("a[href]");
		if (!link) return;
		event.preventDefault();
		const href = link.getAttribute("href") ?? "";
		const group = href.startsWith("#") ? document.getElementById(href.slice(1)) : null;
		if (group && world.contains(group)) camera.reveal(group);
		else toast(`キャンバスではリンクを開きません: ${href}`);
	},
	true,
);

// ── First view: fit once the layout has settled (unless a camera was saved) ──
if (!hasSavedCamera()) {
	let last = "";
	let timer: ReturnType<typeof setTimeout> | undefined;
	const settle = new ResizeObserver(() => {
		const size = `${world.offsetWidth}x${world.offsetHeight}`;
		if (size === last) return;
		last = size;
		clearTimeout(timer);
		timer = setTimeout(() => {
			settle.disconnect();
			camera.fit();
		}, 250);
	});
	settle.observe(world);
}

window.addEventListener("pagehide", () => camera.destroy());
