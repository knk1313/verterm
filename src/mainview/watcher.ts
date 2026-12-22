// Background refresh for the active workspace.

import { api } from "./api";
import type { WorkspaceManager } from "./workspaces";

const POLL_MS = 1500;
/** `mtimeMs` of a tab whose file has disappeared. */
const MISSING = -1;
/** Branch, file tree and git status are re-read every this many polls. */
const SLOW_EVERY = 3;
/** The pull request is looked up at most this often (it calls the network), and right after the branch changes. */
const PR_EVERY_MS = 30_000;

/**
 * Keeps what is on screen in sync with the disk: when an AI agent rewrites a
 * file you are looking at, the preview follows. Only visible tabs are polled.
 */
export function startWatcher(manager: WorkspaceManager, autoReload: () => boolean, onChange: () => void) {
	let tick = 0;
	/** When the pull request of each folder (keyed by its RootApi) was last looked up; missing = look it up now. */
	const prCheckedAt = new WeakMap<object, number>();
	/**
	 * Rounds still in progress (slow disk, a large repository, the network):
	 * skip the beat rather than pile up requests. The two kinds run apart, so
	 * a slow git or pull request lookup (up to 10 s) never holds up the
	 * previews following their files.
	 */
	let following = false;
	let refreshing = false;
	setInterval(() => {
		if (document.hidden) return;
		const slow = ++tick % SLOW_EVERY === 0;
		if (!following) {
			following = true;
			// Errors are the tab's own business (it says so); keep the beat going.
			void followFiles()
				.catch(() => {})
				.finally(() => {
					following = false;
				});
		}
		if (slow && !refreshing) {
			refreshing = true;
			void refreshWorkspace()
				.catch(() => {})
				.finally(() => {
					refreshing = false;
				});
		}
	}, POLL_MS);

	/** Re-read the visible tabs whose files changed on disk. */
	async function followFiles() {
		const workspace = manager.current;
		if (autoReload()) {
			for (const view of workspace.layout.visibleViews()) {
				if (!view.path || !view.reload || view.mtimeMs === undefined || view.holdReload) continue;
				// A tab belongs to the folder it was opened from, which is not
				// necessarily the workspace's current one (the workspace follows `cd`).
				const owner = view.rootId;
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
	}

	/** Diff tabs, branch, file tree, git status and pull request of the current workspace. */
	async function refreshWorkspace() {
		// Diffs have no single mtime to watch: re-read them here, on the slow beat,
		// rather than beside the git status below (two git processes at once).
		if (autoReload()) {
			for (const view of manager.current.layout.visibleViews()) {
				if (view.kind === "diff") await view.reload?.().catch(() => {});
			}
		}
		// These only matter while the window is being used; previews keep
		// following the disk even in the background (that is the point of
		// watching an agent work).
		if (!document.hasFocus()) return;
		const workspace = manager.current;
		const files = workspace.files;
		try {
			const info = await files.info();
			if (workspace.files !== files) return; // the workspace moved to another folder meanwhile
			if (info.branch !== workspace.root.branch) {
				workspace.root = info;
				workspace.pullRequest = null;
				prCheckedAt.delete(files); // a new branch: look its pull request up now
				onChange();
			}
			// Not while the tree is out of sight (the search or changes panel, a hidden column): it is read when shown again.
			if (workspace.explorer.onScreen) await workspace.explorer.refresh();
			await manager.refreshGit(workspace);
			if (Date.now() - (prCheckedAt.get(files) ?? 0) >= PR_EVERY_MS) {
				prCheckedAt.set(files, Date.now());
				const pr = await files.pullRequest().catch(() => null);
				if (workspace.files !== files) return;
				if (pr?.number !== workspace.pullRequest?.number || pr?.state !== workspace.pullRequest?.state) {
					workspace.pullRequest = pr;
					onChange();
				}
			}
		} catch {
			// transient
		}
	}
}
