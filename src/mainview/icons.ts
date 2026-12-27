// Inline SVG icons (16px grid, stroke = currentColor).

import { kindOf } from "./paths";

const svg = (body: string) =>
	`<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const icons = {
	folder: svg('<path d="M1.5 4.5v8h13v-7h-6l-1.5-2h-5.5z"/>'),
	folderOpen: svg('<path d="M1.5 12.5v-9h5l1.5 2h6v2"/><path d="M1.5 12.5l2-5h11.5l-2 5z"/>'),
	file: svg('<path d="M4 1.5h5l3 3v10h-8z"/><path d="M9 1.5v3h3"/>'),
	markdown: svg('<rect x="1.5" y="3.5" width="13" height="9" rx="1.5"/><path d="M4 10V6l2 2.5L8 6v4M11.5 6v4m-1.5-1.5 1.5 1.5 1.5-1.5"/>'),
	pdf: svg('<path d="M4 1.5h5l3 3v10h-8z"/><path d="M9 1.5v3h3"/><path d="M6 11.5v-3h1a1 1 0 0 1 0 2H6"/>'),
	image: svg('<rect x="1.5" y="2.5" width="13" height="11" rx="1.5"/><circle cx="5.5" cy="6" r="1.2"/><path d="M2 12l4-4 3 3 2-2 3 3"/>'),
	terminal: svg('<rect x="1.5" y="2.5" width="13" height="11" rx="1.5"/><path d="M4.5 6l2.5 2-2.5 2M8.5 10.5h3"/>'),
	chevron: svg('<path d="M6 4l4 4-4 4"/>'),
	newFile: svg('<path d="M12 8V4.5l-3-3H4v13h4"/><path d="M9 1.5v3h3M12 10.5v4M10 12.5h4"/>'),
	newFolder: svg('<path d="M14.5 8.5v-3h-6l-1.5-2H1.5v9h7"/><path d="M12.5 10.5v4M10.5 12.5h4"/>'),
	// A toothed wheel (Lucide "settings", ISC licence), scaled from its 24px grid.
	gear: svg('<g transform="scale(0.6667)" stroke-width="2.1"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></g>'),
	plus: svg('<path d="M8 3v10M3 8h10"/>'),
	close: svg('<path d="M4 4l8 8M12 4l-8 8"/>'),
	splitRight: svg('<rect x="1.5" y="2.5" width="13" height="11" rx="1.5"/><path d="M8 2.5v11"/>'),
	splitDown: svg('<rect x="1.5" y="2.5" width="13" height="11" rx="1.5"/><path d="M1.5 8h13"/>'),
	bell: svg('<path d="M4 11.5V7a4 4 0 0 1 8 0v4.5l1.2 1.3H2.8z"/><path d="M6.5 14a1.6 1.6 0 0 0 3 0"/>'),
	bolt: svg('<path d="M9 1.5 3.5 9H8l-1 5.5L12.5 7H8z"/>'),
	warning: svg('<path d="M8 2 14.5 13.5h-13z"/><path d="M8 6.5v3M8 11.5v.01"/>'),
	bot: svg('<rect x="2.5" y="5" width="11" height="8.5" rx="2"/><path d="M8 5V2.5M6 9v.5M10 9v.5"/>'),
	search: svg('<circle cx="7" cy="7" r="4.2"/><path d="M10.2 10.2 14 14"/>'),
	files: svg('<path d="M5.5 1.5h5l3 3v7.5h-8z"/><path d="M10.5 1.5v3h3"/><path d="M5.5 4.5h-3v10h8v-2.5"/>'),
	git: svg('<circle cx="4" cy="3.5" r="1.6"/><circle cx="4" cy="12.5" r="1.6"/><circle cx="12" cy="8" r="1.6"/><path d="M4 5.1v5.8M4 8h6.4"/>'),
	globe: svg('<circle cx="8" cy="8" r="6"/><path d="M2 8h12M8 2c2 2 2 10 0 12M8 2c-2 2-2 10 0 12"/>'),
	back: svg('<path d="M10 3.5 5.5 8l4.5 4.5"/>'),
	forward: svg('<path d="M6 3.5 10.5 8 6 12.5"/>'),
	external: svg('<path d="M9 2.5h4.5V7M13.5 2.5 7.5 8.5M11.5 9.5v4h-9v-9h4"/>'),
	outline: svg('<path d="M2.5 4h11M5 8h8.5M5 12h8.5"/>'),
	diff: svg('<path d="M4.5 2.5v6M1.5 5.5h6M9 12.5h5.5"/><rect x="1.5" y="1.5" width="13" height="13" rx="1.5" opacity="0"/>'),
	branch: svg('<circle cx="4.5" cy="3.5" r="1.5"/><circle cx="4.5" cy="12.5" r="1.5"/><circle cx="11.5" cy="5.5" r="1.5"/><path d="M4.5 5v6M11.5 7c0 2.5-7 1.5-7 4"/>'),
	branchPlus: svg('<circle cx="4.5" cy="3.5" r="1.5"/><circle cx="4.5" cy="12.5" r="1.5"/><path d="M4.5 5v6M4.5 9c4 0 6-.5 6.5-1.5M11.5 2v5M9 4.5h5"/>'),
	refresh: svg('<path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9"/><path d="M13.5 2.5v3h-3"/>'),
	minus: svg('<path d="M3 8h10"/>'),
	fit: svg('<path d="M2 8h12M2 8l2.5-2.5M2 8l2.5 2.5M14 8l-2.5-2.5M14 8l-2.5 2.5"/>'),
	layers: svg('<path d="M8 1.8 14.2 5 8 8.2 1.8 5z"/><path d="m1.8 8 6.2 3.2L14.2 8M1.8 11 8 14.2 14.2 11"/>'),
	command: svg('<path d="M6 6h4v4H6zM6 6H4.3A1.7 1.7 0 1 1 6 4.3zM10 6V4.3A1.7 1.7 0 1 1 11.7 6zM10 10h1.7a1.7 1.7 0 1 1-1.7 1.7zM6 10v1.7A1.7 1.7 0 1 1 4.3 10z"/>'),
	palette: svg('<path d="M8 1.8a6.2 6.2 0 1 0 0 12.4c1 0 1.5-.7 1.5-1.4 0-1-.8-1.3-.8-2.1 0-.7.5-1.2 1.3-1.2h1.6c1.5 0 2.6-1 2.6-2.4C14.2 4 11.4 1.8 8 1.8z"/><path d="M5 6.5v.01M8 4.7v.01M11 6.5v.01M4.8 9.5v.01" stroke-width="1.9"/>'),
	sliders: svg('<path d="M2 4.5h6.5M12 4.5h2M2 11.5h2M7.5 11.5H14"/><circle cx="10.2" cy="4.5" r="1.7"/><circle cx="5.7" cy="11.5" r="1.7"/>'),
	keyboard: svg('<rect x="1.5" y="3.5" width="13" height="9" rx="1.5"/><path d="M4.5 6.5v.01M7 6.5v.01M9.5 6.5v.01M12 6.5v.01M5 9.8h6"/>'),
	pencil: svg('<path d="M10.8 2.7a1.5 1.5 0 0 1 2.1 0l.4.4a1.5 1.5 0 0 1 0 2.1L5.5 13l-3.3.8.8-3.3z"/><path d="m9.5 4 2.5 2.5"/>'),
	trash: svg('<path d="M2.5 4.5h11M6 4.5v-2h4v2M4 4.5l.6 9h6.8l.6-9M6.7 7v4M9.3 7v4"/>'),
	copy: svg('<rect x="5.5" y="5.5" width="8.5" height="8.5" rx="1.5"/><path d="M10.5 5.5V3.5A1.5 1.5 0 0 0 9 2H3.5A1.5 1.5 0 0 0 2 3.5V9a1.5 1.5 0 0 0 1.5 1.5h2"/>'),
	coffee: svg('<path d="M3 6h8v4.5a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3z"/><path d="M11 7h.8a2 2 0 0 1 0 4H11M5.5 2v1.8M8.5 2v1.8"/>'),
	plug: svg('<path d="M5.5 1.5V5M10.5 1.5V5M3.5 5h9v2a4.5 4.5 0 0 1-9 0zM8 11.5v3"/>'),
	activity: svg('<path d="M1.5 8h3l2-5 3 10 2-5h3"/>'),
	arrowUp: svg('<path d="M8 13V3M3.5 7.5 8 3l4.5 4.5"/>'),
	arrowDown: svg('<path d="M8 3v10M3.5 8.5 8 13l4.5-4.5"/>'),
	more: svg('<path d="M3.5 8h.01M8 8h.01M12.5 8h.01" stroke-width="2"/>'),
	stop: svg('<rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor"/>'),
	cloud: svg('<path d="M4.5 12h7.2a2.8 2.8 0 0 0 .4-5.6A4 4 0 0 0 4.4 5.5a2.6 2.6 0 0 0 .1 6.5z"/>'),
};

export function iconFor(path: string): string {
	const kind = kindOf(path);
	return kind === "markdown" ? icons.markdown : kind === "pdf" ? icons.pdf : kind === "image" ? icons.image : icons.file;
}
