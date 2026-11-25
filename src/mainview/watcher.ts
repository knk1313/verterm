// Background refresh for the active workspace.

import { api } from "./api";
import { rootOfKey } from "./viewers";
import type { WorkspaceManager } from "./workspaces";

const POLL_MS = 1500;
/** `mtimeMs` of a tab whose file has disappeared. */
const MISSING = -1;
/** Branch, file tree and git status are re-read every this many polls. */
const SLOW_EVERY = 3;
/** The pull request is looked up every this many polls (it calls the network). */
const PR_EVERY = 20;

/**
 * Keeps what is on screen in sync with the disk: when an AI agent rewrites a
 * file you are looking at, the preview follows. Only visible tabs are polled.
 */
export function startWatcher(manager: WorkspaceManager, autoReload: () => boolean, onChange: () => void) {
	let tick = 0;
	setInterval(async () => {
		if (document.hidden) return;
		const workspace = manager.current;
		const files = workspace.files;
		const slow = ++tick % SLOW_EVERY === 0;

		if (autoReload()) {
			for (const view of workspace.layout.visibleViews()) {
				// Diffs have no single mtime to watch; re-read them on the slow beat.
				if (view.kind === "diff" && slow) await view.reload?.().catch(() => {});
				if (!view.path || !view.reload || view.mtimeMs === undefined) continue;
				// A tab belongs to the folder it was opened from, which is not
				// necessarily the workspace's current one (the workspace follows `cd`).
				const owner = view.key ? rootOfKey(view.key) : null;
				const files = owner && owner !== workspace.files.id ? api.forRoot(owner) : workspace.files;
				try {
					const { mtimeMs } = await files.stat(view.path);
					if (mtimeMs !== view.mtimeMs) {
						view.mtimeMs = mtimeMs;
						await view.reload();
					}
				} catch {
					// Gone (deleted, moved) or mid-write. Tell the tab once; it keeps
					// its content and says the file is missing. It is picked up
					// again if the file reappears.
					if (view.mtimeMs !== MISSING) {
						view.mtimeMs = MISSING;
						if (view.kind === "text" || view.kind === "markdown") await view.reload().catch(() => {});
					}
				}
			}
		}

		// The tree, branch and git status only matter while the window is being
		// used; previews above keep following the disk even in the background
		// (that is the point of watching an agent work).
		if (!slow || !document.hasFocus()) return;
		try {
			const info = await files.info();
			if (workspace.files !== files) return; // the workspace moved to another folder meanwhile
			if (info.branch !== workspace.root.branch) {
				workspace.root = info;
				workspace.pullRequest = null;
				onChange();
			}
			await workspace.explorer.refresh();
			await manager.refreshGit(workspace);
			if (tick % PR_EVERY === SLOW_EVERY || workspace.pullRequest === null) {
				const pr = tick % PR_EVERY === SLOW_EVERY ? await files.pullRequest().catch(() => null) : workspace.pullRequest;
				if (pr?.number !== workspace.pullRequest?.number || pr?.state !== workspace.pullRequest?.state) {
					workspace.pullRequest = pr;
					onChange();
				}
			}
		} catch {
			// transient
		}
	}, POLL_MS);
}
