// The app's icon in the Dock (macOS). The process the Dock shows is Bun
// (Contents/MacOS/bun), started by the bundle's launcher; macOS does not tie
// it to the bundle (it is not the CFBundleExecutable), so the Dock showed a
// blank icon for it. Set the image ourselves, from the bundle's AppIcon.icns.
// Electrobun has no call for this, so it goes through the Objective-C runtime.
// Windows and Linux take the window's icon from the build: nothing to do there.

import { dlopen, FFIType } from "bun:ffi";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

/** The bundle's icon: Contents/Resources/AppIcon.icns, next to Contents/MacOS/bun. */
export const bundleIcon = (executable = process.execPath) => join(dirname(executable), "..", "Resources", "AppIcon.icns");

let lastResult = false;

/** Whether the last setDockIcon read the image and asked for it (smoke runs check it). */
export const dockIconRequested = () => lastResult;

/**
 * Set the Dock icon to `file`. True once the image was read and AppKit asked to
 * use it (on the main thread, later: whether it then did is not known here).
 * False when it could not be (not macOS, no file, no image).
 */
export function setDockIcon(file = bundleIcon()): boolean {
	lastResult = requestDockIcon(file);
	return lastResult;
}

function requestDockIcon(file: string): boolean {
	if (process.platform !== "darwin" || !existsSync(file)) return false;
	try {
		const objc = dlopen("/usr/lib/libobjc.A.dylib", {
			objc_getClass: { args: [FFIType.cstring], returns: FFIType.ptr },
			sel_registerName: { args: [FFIType.cstring], returns: FFIType.ptr },
			objc_msgSend: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.bool], returns: FFIType.ptr },
		});
		try {
			const { objc_getClass: cls, sel_registerName: sel, objc_msgSend: send } = objc.symbols;
			// C strings: Buffers ending in NUL (Bun passes their memory as is).
			const c = (text: string) => Buffer.from(`${text}\0`);
			const path = send(cls(c("NSString")), sel(c("stringWithUTF8String:")), c(file) as never, null, false);
			const image = send(send(cls(c("NSImage")), sel(c("alloc")), null, null, false), sel(c("initWithContentsOfFile:")), path, null, false);
			if (!image) return false;
			const app = send(cls(c("NSApplication")), sel(c("sharedApplication")), null, null, false);
			// AppKit only on the main thread, which Bun's JavaScript may not be on.
			send(app, sel(c("performSelectorOnMainThread:withObject:waitUntilDone:")), sel(c("setApplicationIconImage:")), image, false);
			return true;
		} finally {
			objc.close();
		}
	} catch (error) {
		console.error("[verterm] could not set the Dock icon:", error);
		return false;
	}
}
