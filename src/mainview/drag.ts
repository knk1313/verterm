/** How far one arrow key press moves a handle (px). */
const KEY_STEP = 16;

/**
 * Turn `handle` into a drag handle. `start` runs on mouse-down and returns the
 * callback that receives the pointer offset (px, along `axis`) while dragging.
 * The handle also takes the keyboard: Tab to it, then the arrow keys along
 * `axis` move it by KEY_STEP.
 */
export function dragHandle(handle: HTMLElement, axis: "x" | "y", start: () => (delta: number) => void) {
	handle.tabIndex = 0;
	handle.setAttribute("role", "separator");
	// A handle that moves along x is a vertical line.
	handle.setAttribute("aria-orientation", axis === "x" ? "vertical" : "horizontal");
	handle.addEventListener("keydown", (event) => {
		const keys = axis === "x" ? ["ArrowLeft", "ArrowRight"] : ["ArrowUp", "ArrowDown"];
		const direction = keys.indexOf(event.key);
		if (direction < 0) return;
		event.preventDefault();
		start()(direction === 0 ? -KEY_STEP : KEY_STEP);
	});
	handle.addEventListener("mousedown", (down) => {
		down.preventDefault();
		const onMove = start();
		const classes = ["resizing", axis === "x" ? "resizing-col" : "resizing-row"];
		document.body.classList.add(...classes);
		handle.classList.add("dragging");
		const move = (event: MouseEvent) =>
			onMove(axis === "x" ? event.clientX - down.clientX : event.clientY - down.clientY);
		const up = () => {
			document.body.classList.remove(...classes);
			handle.classList.remove("dragging");
			window.removeEventListener("mousemove", move);
			window.removeEventListener("mouseup", up);
		};
		window.addEventListener("mousemove", move);
		window.addEventListener("mouseup", up);
	});
}
