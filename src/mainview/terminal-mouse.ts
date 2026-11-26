import type { Terminal } from "ghostty-web";

export function attachMouseWheelReporting(term: Terminal, host: HTMLElement, send: (data: string) => void): () => void {
	const handler = (event: WheelEvent) => {
		if (!term.hasMouseTracking() || !term.getMode(1006) || event.deltaY === 0) return false;

		const canvas = host.querySelector("canvas");
		if (!canvas) return true;
		const bounds = canvas.getBoundingClientRect();
		const charWidth = term.renderer?.charWidth ?? 8;
		const charHeight = term.renderer?.charHeight ?? 16;
		const column = Math.max(1, Math.min(term.cols, Math.floor((event.clientX - bounds.left) / charWidth) + 1));
		const row = Math.max(1, Math.min(term.rows, Math.floor((event.clientY - bounds.top) / charHeight) + 1));
		const button = event.deltaY < 0 ? 64 : 65;
		const count = Math.min(5, Math.max(1, Math.round(Math.abs(event.deltaY) / 33)));
		for (let i = 0; i < count; i++) send(`\x1b[<${button};${column};${row}M`);
		return true;
	};

	term.attachCustomWheelEventHandler(handler);
	return () => term.attachCustomWheelEventHandler(undefined);
}
