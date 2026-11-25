/**
 * Turn `handle` into a drag handle. `start` runs on mouse-down and returns the
 * callback that receives the pointer offset (px, along `axis`) while dragging.
 */
export function dragHandle(handle: HTMLElement, axis: "x" | "y", start: () => (delta: number) => void) {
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
