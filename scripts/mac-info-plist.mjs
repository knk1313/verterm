// postBuild hook (electrobun.config.ts): adds privacy usage descriptions to the
// macOS app's Info.plist.
//
// Commands started in verTerm's terminal are attributed to verTerm by macOS
// privacy checks (TCC). Without NSMicrophoneUsageDescription, macOS does not
// ask for permission: it kills the command with SIGABRT the moment it touches
// the microphone (e.g. a recorder run from the shell). Controlling another app
// (osascript) needs NSAppleEventsUsageDescription in the same way: without it the
// request can be refused with no question asked.
//
// It runs twice (electrobun.config.ts): after the build, before the app is
// compressed into the update archive, so the app the installer extracts
// carries it; and after wrapping, because wrapping writes the outer app's
// Info.plist anew (without the key), and that app is the one copied into
// /Applications by hand.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const USAGE_DESCRIPTIONS = {
	NSMicrophoneUsageDescription: "ターミナルで実行したコマンドがマイクを使うため",
	NSAppleEventsUsageDescription: "ターミナルで実行したコマンドがほかのアプリを操作するため",
};

if (process.env.ELECTROBUN_OS === "macos") {
	const buildDir = process.env.ELECTROBUN_BUILD_DIR;
	if (!buildDir || !existsSync(buildDir)) throw new Error(`mac-info-plist: build folder not found: ${buildDir}`);

	const apps = readdirSync(buildDir).filter((name) => name.endsWith(".app"));
	if (apps.length === 0) throw new Error(`mac-info-plist: no .app bundle in ${buildDir}`);

	for (const app of apps) {
		const plist = join(buildDir, app, "Contents", "Info.plist");
		for (const [key, text] of Object.entries(USAGE_DESCRIPTIONS)) {
			// -replace adds the key or overwrites it, so a rebuild into the same folder is fine.
			execFileSync("/usr/bin/plutil", ["-replace", key, "-string", text, plist]);
		}
		console.log(`mac-info-plist: added usage descriptions to ${plist}`);
	}
}
