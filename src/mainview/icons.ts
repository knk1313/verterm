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
	pause: svg('<path d="M6 4v8M10 4v8"/>'),
	play: svg('<path d="M5.5 4v8l6-4z"/>'),
	queue: svg('<path d="M3 4h10M3 8h10M3 12h6M11.5 10.5v4M9.5 12.5h4"/>'),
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
	refresh: svg('<path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9"/><path d="M13.5 2.5v3h-3"/>'),
	minus: svg('<path d="M3 8h10"/>'),
	fit: svg('<path d="M2 8h12M2 8l2.5-2.5M2 8l2.5 2.5M14 8l-2.5-2.5M14 8l-2.5 2.5"/>'),
};

export function iconFor(path: string): string {
	const kind = kindOf(path);
	return kind === "markdown" ? icons.markdown : kind === "pdf" ? icons.pdf : kind === "image" ? icons.image : icons.file;
}
