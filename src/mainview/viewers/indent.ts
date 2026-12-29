// One level of indentation, as a file writes it: what the editor's Tab and
// Enter put in. CodeMirror's own is two spaces whatever the file, so a file
// indented with tabs or four spaces got a mix of both.

/** Lines looked at: the start of a file says how it is indented. */
const MAX_LINES = 2000;
/** Wider steps are text lined up with something above, not a level. */
const WIDEST = 8;

/** A tab, or so many spaces, by most of the lines that go one level in; for a file with none yet, what its language uses. */
export function indentOf(text: string, name: string): string {
	let tabs = 0;
	/** How often a line starts this many spaces further in than the one before. */
	const steps = new Map<number, number>();
	let before = 0;
	for (const line of text.split("\n", MAX_LINES)) {
		const [lead] = /^[ \t]*/.exec(line)!;
		if (lead.length === line.length) continue; // blank
		const step = lead.length - before;
		if (lead.startsWith("\t") && step > 0) tabs++;
		// One space is a comment's " * ", not a level.
		if (!lead.includes("\t") && step > 1 && step <= WIDEST) steps.set(step, (steps.get(step) ?? 0) + 1);
		before = lead.length;
	}
	const [spaces, times] = [...steps].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0] ?? [0, 0];
	if (tabs > times) return "\t";
	return " ".repeat(spaces || (/\.pyi?$/i.test(name) ? 4 : 2));
}
