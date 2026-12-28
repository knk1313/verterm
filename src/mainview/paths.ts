// Helpers for workspace-relative paths (always forward slashes).

const IMAGE = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif"]);
const MARKDOWN = new Set(["md", "markdown", "mdx"]);

export type FileKind = "markdown" | "pdf" | "image" | "text";

function extensionOf(path: string): string {
	const name = path.slice(path.lastIndexOf("/") + 1);
	const dot = name.lastIndexOf(".");
	return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export function kindOf(path: string): FileKind {
	const ext = extensionOf(path);
	if (MARKDOWN.has(ext)) return "markdown";
	if (ext === "pdf") return "pdf";
	if (IMAGE.has(ext)) return "image";
	return "text";
}


/** decodeURIComponent, or the text unchanged when it is not valid percent-encoding ("50%.png"). */
export function decodePath(text: string): string {
	try {
		return decodeURIComponent(text);
	} catch {
		return text;
	}
}

export const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
export const dirName = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");

/** Resolve `relative` against the directory `base`; null if it escapes the workspace. */
export function joinPath(base: string, relative: string): string | null {
	const parts = relative.startsWith("/") ? [] : base.split("/").filter(Boolean);
	for (const part of relative.split("/")) {
		if (!part || part === ".") continue;
		if (part === "..") {
			if (parts.length === 0) return null;
			parts.pop();
		} else {
			parts.push(part);
		}
	}
	return parts.join("/");
}

/** Collapse "." and ".." segments of an absolute, forward-slash path. */
export function normalizePath(path: string): string {
	const parts: string[] = [];
	for (const part of path.split("/")) {
		if (!part || part === ".") continue;
		if (part === "..") parts.pop();
		else parts.push(part);
	}
	return `/${parts.join("/")}`;
}

/** Backslashes to forward slashes ("D:\\a\\b" -> "D:/a/b"). */
export const toPosix = (path: string) => path.replace(/\\/g, "/");

/** "/x", "D:/x" or "D:\\x". */
export const isAbsolutePath = (path: string) => /^(\/|[A-Za-z]:[\\/])/.test(path);
