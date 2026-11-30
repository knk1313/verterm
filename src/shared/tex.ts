// Building .tex files: the pieces that need no file system (the magic
// comment, the command line, the .log), shared by the server and the smoke test.

/** One error or warning from a TeX run. */
export interface TexIssue {
	message: string;
	/**
	 * Root-relative path of the file it is about, or null when the log does not
	 * say (then it is usually the file being built).
	 */
	file: string | null;
	/** 1-based line, or null when the log gives none. */
	line: number | null;
}

export interface TexBuildResult {
	/** The PDF was made without errors (and is worth showing). */
	ok: boolean;
	/** Root-relative path of the file that was built (the `%!TEX root`, or the file itself). */
	source: string;
	/** Root-relative path of the PDF it makes. */
	pdf: string;
	errors: TexIssue[];
	warnings: TexIssue[];
}

/** What the build of a .tex file works on, before it runs. */
export interface TexTarget {
	source: string;
	pdf: string;
}

/** How many lines from the top a `%!TEX root` comment is looked for in (as LaTeX Workshop does). */
const MAGIC_LINES = 20;

/**
 * The file named by a `%!TEX root = main.tex` comment near the top
 * (`% !TeX root=…` too), as written, or null.
 */
export function texRootComment(text: string): string | null {
	for (const line of text.split(/\r?\n/, MAGIC_LINES)) {
		const match = /^\s*%\s*!\s*TEX\s+root\s*=\s*(.+?)\s*$/i.exec(line);
		if (match) return match[1]!;
	}
	return null;
}

/**
 * Split a command line into its arguments, without a shell: spaces separate,
 * single or double quotes keep spaces in one argument, and a backslash
 * escapes a space or a quote (in double quotes, a double quote). Any other
 * backslash is kept, so Windows paths (C:\texlive\bin\lualatex.exe) work
 * unquoted. Nothing is expanded.
 */
export function splitCommand(command: string): string[] {
	const args: string[] = [];
	let current = "";
	let started = false;
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		if (quote) {
			if (ch === quote) quote = null;
			else if (ch === "\\" && quote === '"' && command[i + 1] === '"') current += command[++i];
			else current += ch;
		} else if (ch === "'" || ch === '"') {
			quote = ch;
			started = true;
		} else if (ch === "\\" && i + 1 < command.length && /[\s'"]/.test(command[i + 1]!)) {
			current += command[++i];
			started = true;
		} else if (/\s/.test(ch)) {
			if (started) args.push(current);
			current = "";
			started = false;
		} else {
			current += ch;
			started = true;
		}
	}
	if (started) args.push(current);
	return args;
}

/** TeX wraps log lines at this many characters (max_print_line in TeX Live and MiKTeX). */
const LOG_WIDTH = 79;

/** Undo TeX's line wrapping: a line exactly LOG_WIDTH long goes on in the next one. */
function unwrap(log: string): string[] {
	const lines: string[] = [];
	let pending = "";
	for (const line of log.split(/\r?\n/)) {
		// Wrapping counts bytes in some engines and characters in others: accept both.
		const bytes = new TextEncoder().encode(line).length;
		if (line.length === LOG_WIDTH || bytes === LOG_WIDTH) {
			pending += line;
			continue;
		}
		lines.push(pending + line);
		pending = "";
	}
	if (pending) lines.push(pending);
	return lines;
}

/**
 * The file TeX was reading at each line of the log. TeX prints "(" and the
 * file name when it opens a file and ")" when it closes it. Names are taken
 * as far as the first space or parenthesis: a name with those in it is not
 * recognised, and the issue then has no file (the file being built is used).
 */
function fileStack(lines: string[]): (string | null)[] {
	const stack: (string | null)[] = [];
	const at: (string | null)[] = [];
	for (const line of lines) {
		at.push(topTex(stack));
		// Error and warning text is not file nesting (it may hold parentheses).
		if (/^(! |l\.\d+ |LaTeX |Package |Class |Overfull |Underfull )/.test(line)) continue;
		for (let i = 0; i < line.length; i++) {
			const ch = line[i];
			if (ch === "(") {
				const name = /^[^\s()]+/.exec(line.slice(i + 1))?.[0] ?? "";
				stack.push(/\.(tex|ltx|sty|cls|bbl|aux|toc|clo|cfg|def|fd)$/i.test(name) ? name : null);
				i += name.length;
			} else if (ch === ")") {
				stack.pop();
			}
		}
	}
	return at;
}

/** The innermost .tex file on the stack (packages and fonts are not the user's to fix). */
function topTex(stack: (string | null)[]): string | null {
	for (let i = stack.length - 1; i >= 0; i--) {
		const name = stack[i];
		if (name && /\.(tex|ltx)$/i.test(name)) return name;
	}
	return null;
}

/** Warnings worth showing, with where their line number is written. */
const WARNINGS: { start: RegExp; line?: RegExp }[] = [
	{ start: /^(LaTeX( Font)?|Package \S+|Class \S+) Warning: /, line: /on input line (\d+)/ },
	{ start: /^(Overfull|Underfull) \\[hv]box /, line: /at lines? (\d+)/ },
];

/**
 * Errors and warnings in a TeX .log. Files are as the log names them
 * (relative to the folder TeX ran in, e.g. "./chapter.tex"); the caller
 * turns them into root-relative paths. Duplicates are dropped.
 */
export function parseTexLog(log: string): { errors: TexIssue[]; warnings: TexIssue[] } {
	const lines = unwrap(log);
	const files = fileStack(lines);
	const errors: TexIssue[] = [];
	const warnings: TexIssue[] = [];
	const seen = new Set<string>();
	const add = (list: TexIssue[], issue: TexIssue) => {
		const key = JSON.stringify(issue);
		if (seen.has(key)) return;
		seen.add(key);
		list.push(issue);
	};

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		// -file-line-error style: "./main.tex:12: Undefined control sequence."
		const located = /^(.+\.(?:tex|ltx)):(\d+): (.+)$/.exec(line);
		if (line.startsWith("! ") || located) {
			let message = located ? located[3]! : line.slice(2);
			let lineNumber: number | null = located ? Number(located[2]) : null;
			// The context lines follow, up to "l.<n> ..." where TeX stopped.
			for (let j = i + 1; j < Math.min(lines.length, i + 12); j++) {
				const where = /^l\.(\d+)\b/.exec(lines[j]!);
				if (where) {
					lineNumber ??= Number(where[1]);
					break;
				}
				if (lines[j]!.startsWith("! ")) break;
			}
			message = message.replace(/\.$/, "");
			add(errors, { message, file: located ? located[1]! : files[i]!, line: lineNumber });
			continue;
		}
		for (const kind of WARNINGS) {
			if (!kind.start.test(line)) continue;
			// A warning goes on in the lines that follow, indented or prefixed with
			// "(package)", until a blank line.
			let text = line;
			const file = files[i]!;
			for (let j = i + 1; j < lines.length; j++) {
				const next = lines[j]!;
				if (!next.trim() || !/^(\s|\([\w@.-]+\)\s)/.test(next)) break;
				text += ` ${next.replace(/^\([\w@.-]+\)\s+/, "").trim()}`;
				i = j;
			}
			const number = kind.line?.exec(text)?.[1];
			const message = text.replace(/\s+/g, " ").replace(/\.$/, "");
			add(warnings, { message, file, line: number ? Number(number) : null });
			break;
		}
	}
	return { errors, warnings };
}
