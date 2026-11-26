// Character encoding for shells started by verTerm.
//
// A terminal emulator is expected to tell the shell which encoding it speaks.
// When verTerm is started from a terminal it inherits LANG, but when it is
// started as an app (Finder, Dock, Spotlight) there is none, and the shell
// falls back to the "C" locale: typed Japanese shows up as <e6><97><a5>, and
// `ls` prints ??? for non-ASCII file names. So: if the environment does not
// already select UTF-8, do it here.

import { existsSync } from "node:fs";

const isUtf8 = (value: string | undefined) => /utf-?8/i.test(value ?? "");

/** The user's macOS region setting, e.g. "ja_JP" (null elsewhere or on failure). */
function macLocale(): string | null {
	if (process.platform !== "darwin") return null;
	try {
		const result = Bun.spawnSync(["defaults", "read", "-g", "AppleLocale"]);
		// "en_JP@calendar=japanese" -> "en_JP"
		const name = result.stdout.toString().trim().split("@")[0] ?? "";
		return /^[a-z]{2,3}_[A-Z]{2}$/.test(name) ? name : null;
	} catch {
		return null;
	}
}

let cached: Record<string, string> | null = null;

/**
 * Variables to add to a shell's environment so it uses UTF-8.
 * Empty if the environment already does, and on Windows (where the console
 * is not locale-driven).
 */
export function utf8Locale(env: Record<string, string | undefined>): Record<string, string> {
	if (process.platform === "win32") return {};
	// The effective character type is LC_ALL, else LC_CTYPE, else LANG.
	const effective = env.LC_ALL || env.LC_CTYPE || env.LANG;
	if (isUtf8(effective)) return {};
	if (cached) return cached;

	// Prefer the user's own language so messages and sorting stay familiar,
	// but only if the system actually has that locale ("en_JP" does not exist).
	const preferred = macLocale();
	const name =
		preferred && existsSync(`/usr/share/locale/${preferred}.UTF-8`)
			? `${preferred}.UTF-8`
			: process.platform === "darwin"
				? "en_US.UTF-8"
				: "C.UTF-8";
	// LC_ALL / LC_CTYPE would override LANG, so a non-UTF-8 value there must go too.
	cached = { LANG: name, ...(env.LC_ALL ? { LC_ALL: name } : {}), ...(env.LC_CTYPE ? { LC_CTYPE: name } : {}) };
	return cached;
}

/**
 * Holds back a multi-byte UTF-8 character that is cut in half at the end of a
 * chunk, so every chunk handed on ends on a character boundary. PTY reads
 * split wherever the buffer happens to end; a terminal that decodes each
 * chunk on its own would turn the two halves into garbage.
 */
export class Utf8Chunker {
	private pending: Uint8Array | null = null;

	push(chunk: Uint8Array): Uint8Array {
		let data = chunk;
		if (this.pending) {
			data = new Uint8Array(this.pending.length + chunk.length);
			data.set(this.pending);
			data.set(chunk, this.pending.length);
			this.pending = null;
		}
		// Look at most 3 bytes back for the start of an unfinished character.
		for (let back = 1; back <= Math.min(3, data.length); back++) {
			const byte = data[data.length - back]!;
			if (byte < 0x80) break; // ASCII: nothing is pending
			if (byte >= 0xc0) {
				const needed = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : 2;
				if (back < needed) {
					this.pending = data.slice(data.length - back);
					return data.subarray(0, data.length - back);
				}
				break; // complete character
			}
			// 0x80..0xBF: continuation byte, keep looking for its lead byte
		}
		return data;
	}
}
