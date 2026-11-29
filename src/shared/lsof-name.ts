// How lsof writes a file name (process-info.ts reads the shells' working
// directories with it), and the name it stands for. Shared so the smoke test
// can check it in the view.

const LSOF_ESCAPES: Record<string, number> = { "\\": 0x5c, n: 0x0a, t: 0x09, r: 0x0d, b: 0x08, f: 0x0c };

/**
 * A name as lsof prints it, back to the real one. lsof escapes what it does
 * not consider printable: without a UTF-8 locale (an app opened from Finder)
 * every byte of a Japanese folder name becomes "\xe3", and in any locale a
 * backslash is doubled and control characters are written as "\n" or "^A".
 * "^A" is left as it is: lsof prints a literal "^A" the same way, and a caret
 * in a folder name is far likelier than a control character.
 */
export function unescapeLsof(name: string): string {
	if (!name.includes("\\")) return name;
	const bytes: number[] = [];
	const encoder = new TextEncoder();
	for (let at = 0; at < name.length; ) {
		const hex = name[at] === "\\" && name[at + 1] === "x" ? /^[0-9a-fA-F]{2}/.exec(name.slice(at + 2)) : null;
		if (hex) {
			bytes.push(Number.parseInt(hex[0], 16));
			at += 4;
		} else if (name[at] === "\\" && name[at + 1] !== undefined && name[at + 1]! in LSOF_ESCAPES) {
			bytes.push(LSOF_ESCAPES[name[at + 1]!]!);
			at += 2;
		} else {
			const char = String.fromCodePoint(name.codePointAt(at)!);
			bytes.push(...encoder.encode(char));
			at += char.length;
		}
	}
	return new TextDecoder().decode(new Uint8Array(bytes));
}

/** Parse `lsof -F pn` output into pid -> names. */
export function parseLsof(output: string): Map<number, string[]> {
	const byPid = new Map<number, string[]>();
	let pid = 0;
	for (const line of output.split("\n")) {
		if (line.startsWith("p")) pid = Number(line.slice(1));
		else if (line.startsWith("n") && pid) byPid.set(pid, [...(byPid.get(pid) ?? []), unescapeLsof(line.slice(1))]);
	}
	return byPid;
}
