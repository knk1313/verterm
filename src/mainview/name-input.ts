// The text field a name is typed into, in place of the name: a file's in the
// tree, a group's in its row of the sidebar. One field for both, so they look
// and behave the same: Enter takes the name, Esc gives it up, and leaving the
// field takes it too.

import { h } from "./dom";
import { composing } from "./ime";

export interface NameInputOptions {
	placeholder?: string;
	/** Said by a screen reader: the field has no visible label. */
	label?: string;
	/** What is selected when the field opens: the whole name, or a file name without its extension. */
	select?: "all" | "stem";
}

/**
 * The field, holding `initial`. It takes the keyboard once it is in the page.
 * `finish` is called once, with whether the name was taken (Enter, or the
 * keyboard leaving the field) or given up (Esc); the field's value is the name
 * as typed. Removing the field is up to the caller.
 */
export function nameInput(initial: string, options: NameInputOptions, finish: (accept: boolean, input: HTMLInputElement) => void): HTMLInputElement {
	const input = h("input.field.name-input", { type: "text", value: initial, spellcheck: "false", placeholder: options.placeholder, "aria-label": options.label });
	let done = false;
	const end = (accept: boolean) => {
		if (done) return;
		done = true;
		finish(accept, input);
	};
	input.addEventListener("keydown", (event) => {
		// The keys are for the name: not shortcuts of the row or the list the field is in.
		event.stopPropagation();
		if (composing(event)) return; // the Enter that confirms a conversion is not the name
		if (event.key === "Enter") end(true);
		else if (event.key === "Escape") end(false);
	});
	input.addEventListener("blur", () => end(true));
	// A click in the field places the caret: it is not a press (or the start of a drag) of what holds the field.
	for (const type of ["mousedown", "click", "dblclick"]) input.addEventListener(type, (event) => event.stopPropagation());
	// Focus once the field is in the document.
	queueMicrotask(() => {
		input.focus();
		const dot = initial.lastIndexOf(".");
		input.setSelectionRange(0, options.select === "stem" && dot > 0 ? dot : initial.length);
	});
	return input;
}
