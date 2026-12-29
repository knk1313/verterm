// Images pasted into the conversation view's box. Claude Code attaches an image
// whose path is pasted into its prompt, so each one is saved as a file first:
// in a folder only the user can read, removed when the app quits.

import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const MAX_IMAGE_BYTES = 32 * 1024 * 1024;

/** The extension of an image Claude Code takes, told from its first bytes; null for anything else. */
function extensionOf(bytes: Uint8Array): string | null {
	const head = String.fromCharCode(...bytes.subarray(0, 12));
	if (head.startsWith("\x89PNG\r\n\x1a\n")) return "png";
	if (head.startsWith("\xff\xd8\xff")) return "jpg";
	if (head.startsWith("GIF8")) return "gif";
	if (head.startsWith("RIFF") && head.slice(8) === "WEBP") return "webp";
	return null;
}

const PREFIX = "verterm-images-";
let folder: string | null = null;
let count = 0;

process.on("exit", () => {
	if (folder) rmSync(folder, { recursive: true, force: true });
});

/** At launch: remove the folders of runs that ended without doing it (a crash). They are named by process id. */
export function removeLeftoverImages(): void {
	try {
		for (const name of readdirSync(tmpdir())) {
			const pid = name.startsWith(PREFIX) ? /^(\d+)-/.exec(name.slice(PREFIX.length))?.[1] : undefined;
			if (!pid) continue;
			try {
				process.kill(Number(pid), 0); // only asks whether it runs
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ESRCH") rmSync(join(tmpdir(), name), { recursive: true, force: true });
			}
		}
	} catch {
		// Not readable: they stay, for the system to clean up.
	}
}

/** A request's body, or null as soon as it is larger than an image may be. */
export async function readImageBody(body: Request["body"]): Promise<Uint8Array | null> {
	const chunks: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of body ?? []) {
		size += chunk.length;
		if (size > MAX_IMAGE_BYTES) return null;
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

/** Save an image and return its path; null if it is not one Claude Code takes. */
export async function savePastedImage(bytes: Uint8Array): Promise<string | null> {
	const extension = extensionOf(bytes);
	if (!extension) return null;
	// Made again if the system cleaned it up meanwhile. (Mode 0700.)
	if (!folder || !existsSync(folder)) folder = mkdtempSync(join(tmpdir(), `${PREFIX}${process.pid}-`));
	const path = join(folder, `image-${++count}.${extension}`);
	await writeFile(path, bytes, { mode: 0o600 });
	return path;
}
