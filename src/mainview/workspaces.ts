// cmux-style workspaces: each one is a folder with its own pane layout, file
// tree and row in the sidebar. Terminals of hidden workspaces keep running.

import type { ClientBootstrap, GitStatus, PullRequest, RootInfo, TerminalStatus } from "../shared/config";
import { api, type RootApi } from "./api";
import { Explorer } from "./explorer";
import { PaneLayout, type TabView } from "./layout";
import { NotificationCenter } from "./notifications";
import { createTerminalTab, type TerminalTab } from "./terminal";
import { createBrowserTab, createDiffTab, createFileTab, diffKey, fileKey, type ViewerContext } from "./viewers";

export interface Workspace {
	root: RootInfo;
	files: RootApi;
	layout: PaneLayout;
	explorer: Explorer;
	/** Changed files, refreshed by the watcher. null = not loaded yet. */
	git: GitStatus | null;
	pullRequest: PullRequest | null;
}

export interface OpenedFile {
	view: TabView;
	loaded: Promise<void>;
}

/** What the sidebar shows about a workspace's terminals. */
export interface WorkspaceActivity {
	cwd: string | null;
	agent: string | null;
	process: string | null;
	busy: boolean;
	ports: number[];
}

const isInside = (path: string, folder: string) =>
	path === folder || path.startsWith(`${folder}/`) || path.startsWith(`${folder}\\`);

export class WorkspaceManager {
	readonly list: Workspace[] = [];
	readonly notifications: NotificationCenter;
	private active: Workspace | null = null;
	private notifyQueued = false;

	constructor(
		private boot: ClientBootstrap,
		/** Where pane layouts are mounted. */
		private stage: HTMLElement,
		/** Where the active workspace's file tree is mounted. */
		private treeHost: HTMLElement,
		/** Called (batched) whenever something the sidebar shows may have changed. */
		private onChange: () => void,
	) {
		this.notifications = new NotificationCenter({
			isVisible: (owner, view) => owner === this.active && (owner as Workspace).layout.visibleViews().includes(view),
			reveal: (owner, view) => {
				this.switchTo(owner as Workspace);
				(owner as Workspace).layout.revealView(view);
			},
			ownerName: (owner) => (owner as Workspace).root.name,
			onChange: () => this.notify(),
		});
		// Coming back to the window acknowledges what is in front.
		window.addEventListener("focus", () => this.notify());
	}

	get current(): Workspace {
		if (!this.active) throw new Error("no workspace yet");
		return this.active;
	}

	/** Open a workspace on `root` (default: same folder as the current one) with one terminal. */
	create(root: RootInfo = this.current.root): { workspace: Workspace; terminal: TerminalTab } {
		const files = api.forRoot(root.id);
		let lastTerminal!: TerminalTab;
		const workspace: Workspace = {
			root,
			files,
			git: null,
			pullRequest: null,
			explorer: new Explorer(files, root.path, (path) => void this.openFile(workspace, path)),
			layout: new PaneLayout({
				createTerminal: () => {
					lastTerminal = this.createTerminal(workspace);
					return lastTerminal;
				},
				onChange: () => this.notify(),
			}),
		};
		const at = this.active ? this.list.indexOf(this.active) + 1 : this.list.length;
		this.list.splice(at, 0, workspace);
		this.stage.append(workspace.layout.el);
		workspace.explorer.refresh().catch(console.error);
		this.switchTo(workspace);
		workspace.layout.newTerminal();
		return { workspace, terminal: lastTerminal };
	}

	close(workspace: Workspace) {
		const index = this.list.indexOf(workspace);
		if (index < 0) return;
		this.list.splice(index, 1);
		workspace.layout.dispose();
		this.notifications.forget((notice) => notice.owner === workspace);
		if (this.list.length === 0) {
			this.active = null;
			this.create(this.boot.root); // never leave the window empty
		} else if (workspace === this.active) {
			this.switchTo(this.list[Math.max(0, index - 1)]!);
		} else {
			this.notify();
		}
	}

	switchTo(workspace: Workspace) {
		if (this.active && this.active !== workspace) this.active.layout.hide();
		this.active = workspace;
		for (const each of this.list) each.layout.el.hidden = each !== workspace;
		this.treeHost.replaceChildren(workspace.explorer.el);
		workspace.layout.show();
		this.notify();
	}

	/** Select by position; indexes past the end select the last workspace. */
	select(index: number) {
		this.switchTo(this.list[Math.min(index, this.list.length - 1)]!);
	}

	cycle(delta: number) {
		const next = (this.list.indexOf(this.current) + delta + this.list.length) % this.list.length;
		this.switchTo(this.list[next]!);
	}

	/** Ask for a folder and open it as a new workspace. */
	async openFolder() {
		try {
			const { root } = await api.pickFolder();
			if (root) this.create(root);
		} catch (error) {
			console.error(error);
		}
	}

	/**
	 * Open a file tab in the focused pane, or bring it to the front if it is
	 * already open. `at` scrolls to a line once the content is there.
	 */
	openFile(workspace: Workspace, path: string, at?: { line: number; column?: number; length?: number }): OpenedFile {
		const jump = (view: TabView) => {
			if (at) view.goToLine?.(at.line, at.column, at.length);
		};
		const existing = workspace.layout.findByKey(fileKey(workspace.files.id, path));
		if (existing) {
			workspace.layout.revealView(existing);
			jump(existing);
			return { view: existing, loaded: Promise.resolve() };
		}
		const files = workspace.files;
		const view = createFileTab(path, this.viewerContext(workspace));
		workspace.layout.open(view);
		const loaded = (async () => {
			await view.reload?.();
			view.mtimeMs = (await files.stat(path).catch(() => null))?.mtimeMs;
			jump(view);
		})();
		loaded.catch(console.error);
		return { view, loaded };
	}

	/** Show a file's changes against HEAD. */
	openDiff(workspace: Workspace, path: string): OpenedFile {
		const existing = workspace.layout.findByKey(diffKey(workspace.files.id, path));
		if (existing) {
			workspace.layout.revealView(existing);
			return { view: existing, loaded: existing.reload?.() ?? Promise.resolve() };
		}
		const view = createDiffTab(path, this.viewerContext(workspace));
		workspace.layout.open(view);
		const loaded = view.reload?.() ?? Promise.resolve();
		loaded.catch(console.error);
		return { view, loaded };
	}

	/** Open the built-in browser in a pane to the right (cmux's Cmd+Shift+L). */
	openBrowser(workspace: Workspace, url = "about:blank") {
		const view = createBrowserTab(url, this.viewerContext(workspace));
		workspace.layout.openBeside(view);
		return view;
	}

	async refreshGit(workspace: Workspace) {
		const status = await workspace.files.gitStatus().catch(() => null);
		workspace.git = status;
		workspace.explorer.setGitStatus(status);
		this.notify();
	}

	terminals(workspace: Workspace): TerminalTab[] {
		return workspace.layout.views().filter((view): view is TerminalTab => view.kind === "terminal");
	}

	/** The terminal the workspace "is in": the focused one, else one running an agent, else the first. */
	private primaryTerminal(workspace: Workspace): TerminalTab | null {
		const terminals = this.terminals(workspace);
		return (
			terminals.find((terminal) => terminal === workspace.layout.activeView) ??
			terminals.find((terminal) => terminal.status?.agent) ??
			terminals[0] ??
			null
		);
	}

	activity(workspace: Workspace): WorkspaceActivity {
		const terminals = this.terminals(workspace);
		const primary = this.primaryTerminal(workspace)?.status ?? null;
		const withAgent = terminals.find((terminal) => terminal.status?.agent)?.status ?? null;
		const ports = new Set(terminals.flatMap((terminal) => terminal.status?.ports ?? []));
		return {
			cwd: primary?.cwd ?? null,
			agent: withAgent?.agent ?? null,
			process: (withAgent ?? primary)?.process ?? null,
			busy: (withAgent ?? primary)?.busy ?? false,
			ports: [...ports].sort((a, b) => a - b),
		};
	}

	private viewerContext(workspace: Workspace): ViewerContext {
		return {
			boot: this.boot,
			files: workspace.files,
			openFile: (target, line) => void this.openFile(workspace, target, line ? { line } : undefined),
			changed: (view) => workspace.layout.refresh(view),
		};
	}

	private createTerminal(workspace: Workspace): TerminalTab {
		return createTerminalTab(this.boot, workspace.files, workspace.root.display, {
			onTitle: (view, title) => workspace.layout.setTitle(view, title),
			onBell: (view) => workspace.layout.markAttention(view, workspace === this.active),
			onNotify: (view, title, body) => {
				if (this.notifications.add(workspace, view, title, body)) {
					workspace.layout.markAttention(view, workspace === this.active);
				}
			},
			onStatus: (view, status) => this.onTerminalStatus(workspace, view as TerminalTab, status),
		});
	}

	/** Shell integration: tab titles and the workspace's folder follow `cd`. */
	private onTerminalStatus(workspace: Workspace, terminal: TerminalTab, status: TerminalStatus) {
		if (status.cwd) workspace.layout.setTitle(terminal, status.cwd);
		// Leaving the workspace's folder re-roots it on the new location (its git
		// repository if it is in one). Moving around inside the folder does not.
		const leftRoot = status.cwdPath !== null && !isInside(status.cwdPath, workspace.root.path);
		if (leftRoot && status.root && terminal === this.primaryTerminal(workspace)) {
			this.setRoot(workspace, status.root);
		}
		this.notify();
	}

	private setRoot(workspace: Workspace, root: RootInfo) {
		if (root.id === workspace.root.id) return;
		workspace.root = root;
		workspace.files = api.forRoot(root.id);
		workspace.git = null;
		workspace.pullRequest = null;
		workspace.explorer.reset(workspace.files, root.path).catch(console.error);
		void this.refreshGit(workspace);
	}

	/** Coalesce bursts of events into one sidebar update. */
	private notify() {
		if (this.notifyQueued) return;
		this.notifyQueued = true;
		queueMicrotask(() => {
			this.notifyQueued = false;
			const workspace = this.active;
			if (!workspace) return;
			const front = workspace.layout.activeView;
			workspace.explorer.select(front?.path ?? null);
			if (front && document.hasFocus()) this.notifications.markRead(front);
			this.onChange();
		});
	}
}
