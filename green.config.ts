// Green の既定設定。ここを書き換えて再ビルドするか、
// ~/.green/config.json に同じ形の JSON（一部だけでも可）を置くと上書きできます。
import { defineConfig } from "./src/shared/config";

export default defineConfig({
	workspace: null,
	// ニュートラルなダークグレーに、緑はアクセント（選択・フォーカス・カーソル）だけ。
	theme: {
		accent: "#39FF14",
		accentSoft: "#2FD411",
		background: "#1e1e1e",
		surface: "#1b1b1b",
		surfaceRaised: "#2a2a2a",
		border: "#2e2e2e",
		text: "#d4d4d4",
		textMuted: "#8a8a8a",
	},
	terminal: {
		shell: null,
		shellArgs: null,
		foreground: null, // 例: "#39FF14" にすると文字も緑になります
		fontFamily:
			'"JetBrains Mono", "SF Mono", Menlo, "Cascadia Mono", Consolas, monospace',
		fontSize: 13,
		scrollback: 10000,
		cursorBlink: true,
	},
	explorer: {
		exclude: [".git", ".DS_Store", "node_modules", ".hutch", ".cottontail-tmp"],
		showHidden: true,
	},
	preview: {
		autoReload: true,
		maxTextBytes: 2_000_000,
		openBeside: true,
	},
	editor: {
		autoSaveDelay: false, // 例: 1000 にすると、入力が1秒止まるたびに保存します
	},
	session: {
		restore: true,
	},
	notifications: {
		desktop: true,
	},
	usage: {
		show: true,
	},
	// cmux と同じ割り当て。Windows/Linux での読み替えは src/shared/config.ts を参照。
	keys: {
		newWorkspace: ["cmd+n"],
		closeWorkspace: ["cmd+shift+w"],
		nextWorkspace: ["ctrl+cmd+]"],
		prevWorkspace: ["ctrl+cmd+["],
		newTab: ["cmd+t"],
		closeTab: ["cmd+w"],
		nextTab: ["cmd+shift+]", "ctrl+tab"],
		prevTab: ["cmd+shift+[", "ctrl+shift+tab"],
		splitRight: ["cmd+d"],
		splitDown: ["cmd+shift+d"],
		focusLeft: ["alt+cmd+left"],
		focusRight: ["alt+cmd+right"],
		focusUp: ["alt+cmd+up"],
		focusDown: ["alt+cmd+down"],
		toggleSidebar: ["cmd+b"],
		toggleFilePanel: ["cmd+shift+e"],
		openFolder: ["cmd+o"],
		quickOpen: ["cmd+p"],
		searchFiles: ["cmd+shift+f"],
		find: ["cmd+f"],
		jumpToUnread: ["cmd+shift+u"],
		toggleNotifications: ["cmd+i"],
		openBrowser: ["cmd+shift+l"],
		focusTerminal: ["ctrl+`"],
		commandPalette: ["cmd+shift+p"],
		zoomIn: ["cmd+="],
		zoomOut: ["cmd+-"],
		zoomReset: ["cmd+0"],
		clearTerminal: ["cmd+k"],
		openSettings: ["cmd+,"],
	},
});
