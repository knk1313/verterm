import type { Terminal } from "ghostty-web";

export function attachMouseWheelReporting(term: Terminal, host: HTMLElement, send: (data: string) => void): () => void {
	let accumulatedDeltaY = 0;
	const handler = (event: WheelEvent) => {
		if (!term.hasMouseTracking() || !term.getMode(1006)) {
			accumulatedDeltaY = 0;
			return false;
		}
		if (event.deltaY === 0) return false;

		const canvas = host.querySelector("canvas");
		if (!canvas) return true;
		const bounds = canvas.getBoundingClientRect();
		const charWidth = term.renderer?.charWidth ?? 8;
		const charHeight = term.renderer?.charHeight ?? 16;
		const column = Math.max(1, Math.min(term.cols, Math.floor((event.clientX - bounds.left) / charWidth) + 1));
		const row = Math.max(1, Math.min(term.rows, Math.floor((event.clientY - bounds.top) / charHeight) + 1));
		accumulatedDeltaY += event.deltaY;
		const direction = Math.sign(accumulatedDeltaY);
		const pending = Math.floor(Math.abs(accumulatedDeltaY) / 33);
		const count = Math.min(5, pending);
		const button = direction < 0 ? 64 : 65;
		for (let i = 0; i < count; i++) send(`\x1b[<${button};${column};${row}M`);
		accumulatedDeltaY = pending > count ? 0 : accumulatedDeltaY - direction * count * 33;
		return true;
	};

	term.attachCustomWheelEventHandler(handler);
	return () => term.attachCustomWheelEventHandler(undefined);
}
