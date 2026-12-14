// cmux-style workspaces: each one is a folder with its own pane layout, file
// tree and row in the sidebar. Terminals of hidden workspaces keep running.

import type {
	ClientBootstrap,
	FolderCommand,
	FolderLayoutInfo,
	FolderLayoutSource,
	GitStatus,
	LayoutState,
	PullRequest,
	RootInfo,
	SessionState,
	TabState,
	TerminalStatus,
	AgentState,
} from "../shared/config";
import { agentTitle, sameJson } from "../shared/config";
import { api, type RootApi } from "./api";
import { Explorer } from "./explorer";
import { approvalBar, specFromLayout } from "./folder-layout";
import { PaneLayout, type TabView } from "./layout";
import { isAbsolutePath, normalizePath, toPosix } from "./paths";
import { NotificationCenter } from "./notifications";
import { toast } from "./overlay";
import { createTerminalTab, type TerminalTab } from "./terminal";
import { commitDiffKey, createBrowserTab, createCommitDiffTab, createDiffTab, createFileTab, diffKey, fileKey, type ViewerContext } from "./viewers";

export interface Workspace {
	root: RootInfo;
	files: RootApi;
	layout: PaneLayout;
	explorer: Explorer;
	/** Changed files, refreshed by the watcher. null = not loaded yet (or the last read failed). */
	git: GitStatus | null;
	/** The last attempt to read the git status failed. */
	gitFailed: boolean;
	pullRequest: PullRequest | null;
	/** Lines a program set with `verterm status set <key> <text>`, shown in the sidebar row (src/mainview/control.ts). */
	status: Map<string, string>;
}

export interface OpenedFile {
	view: TabView;
	loaded: Promise<void>;
}

/** What the sidebar shows about a workspace's terminals. */
export interface WorkspaceActivity {
	cwd: string | null;
	agent: string | null;
	/** What an agent reported through its hooks; the most urgent one across the workspace's terminals. */
	agentState: AgentState | null;
	process: string | null;
	busy: boolean;
	ports: number[];
}

/** Reports of the same state closer together than this are one turn (see noticeAgentState). */
const SAME_TURN_MS = 3000;

const isInside = (path: string, folder: string) =>
	path === folder || path.startsWith(`${folder}/`) || path.startsWith(`${folder}\\`);

export class WorkspaceManager {
	readonly list: Workspace[] = [];
	/** Each folder's absolute path by its root id: tabs keep the root they were opened from (see followMove). */
	private rootPaths = new Map<string, string>();
	readonly notifications: NotificationCenter<Workspace>;
	private active: Workspace | null = null;
	/** What the tree was last told to select, and in which workspace (see notify). */
	private revealedIn: Workspace | null = null;
	private revealedPath: string | null = null;
	private notifyQueued = false;
	/** Workspaces whose close was refused with a warning a moment ago: closing them again goes through. */
	private closeWarned = new Set<Workspace>();
	/** The last agent state each terminal reported (see noticeAgentState). */
	private agentStates = new WeakMap<TerminalTab, Pick<AgentState, "state" | "since"> | null>();

	constructor(
		private boot: ClientBootstrap,
		/** Where pane layouts are mounted. */
		private stage: HTMLElement,
		/** Where the active workspace's file tree is mounted. */
		private treeHost: HTMLElement,
		/** Called (batched) whenever something the sidebar shows may have changed. */
		private onChange: () => void,
	) {
		this.notifications = new NotificationCenter<Workspace>({
			isVisible: (owner, view) => owner === this.active && owner.layout.visibleViews().includes(view),
			reveal: (owner, view) => {
				this.switchTo(owner);
				owner.layout.revealView(view);
			},
			ownerName: (owner) => owner.root.name,
			onChange: () => this.notify(),
		});
		// Coming back to the window acknowledges what is in front.
		window.addEventListener("focus", () => this.notify());
	}

	get current(): Workspace {
		if (!this.active) throw new Error("no workspace yet");
		return this.active;
	}

	/**
	 * Open a workspace on `root` (default: same folder as the current one).
	 * It starts with one terminal, or with `saved` tabs and splits from a previous run.
	 * With `folder` (the folder's own layout, as `saved`), its terminals run their commands
	 * once allowed (see startCommands).
	 */
	create(root: RootInfo = this.current.root, saved?: LayoutState, folder?: FolderLayoutInfo): { workspace: Workspace; terminal: TerminalTab } {
		const files = api.forRoot(root.id);
		this.rootPaths.set(root.id, root.path);
		let lastTerminal!: TerminalTab;
		const workspace: Workspace = {
			root,
			files,
			git: null,
			gitFailed: false,
			pullRequest: null,
			status: new Map(),
			explorer: new Explorer(
				files,
				root.path,
				(path) => void this.openFile(workspace, path),
				() => workspace.layout.activeView?.focus?.(),
				{
					blocker: (files, from) => this.moveBlocker(files, from),
					moved: (files, from, to) => this.followMove(files, from, to),
				},
			),
			layout: new PaneLayout({
				createTerminal: () => {
					lastTerminal = this.createTerminal(workspace);
					return lastTerminal;
				},
				createBrowser: () => createBrowserTab("about:blank", this.viewerContext(workspace)),
				onChange: () => this.notify(),
				// A closed tab's notices can no longer be read by looking at it.
				onViewClosed: (view) => this.notifications.forget((notice) => notice.view === view),
			}),
		};
		const at = this.active ? this.list.indexOf(this.active) + 1 : this.list.length;
		this.list.splice(at, 0, workspace);
		this.stage.append(workspace.layout.el);
		workspace.explorer.refresh().catch(console.error);
		this.switchTo(workspace);
		const restored = saved ? workspace.layout.restore(saved, (tab) => this.restoreTab(workspace, tab, !!folder)) : false;
		if (!restored) workspace.layout.newTerminal();
		if (folder && restored) this.startCommands(workspace, folder);
		return { workspace, terminal: lastTerminal };
	}

	/**
	 * Run the commands the folder's own layout gives its terminals. The user's
	 * own layout runs at once; the folder's file (which may come from anyone, as
	 * a cloned repository) runs once they approve its content, which is then
	 * remembered until the file changes.
	 */
	private startCommands(workspace: Workspace, folder: FolderLayoutInfo) {
		const terminals = workspace.layout
			.views()
			.filter((view): view is TerminalTab => view.kind === "terminal" && !!(view as TerminalTab).startCommand);
		if (terminals.length === 0) return;
		const runAll = () => {
			for (const view of terminals) runIn(view, view.startCommand!);
		};
		if (folder.layoutSource === "personal" || folder.trusted) return runAll();
		this.askToRun(workspace, terminals[0]!, folder, runAll);
	}

	/**
	 * Show every command of the folder's file over `view` (approving its content approves them
	 * all, the palette's too); on 実行する, approve the file as it was read and call `run`.
	 */
	private askToRun(workspace: Workspace, view: TerminalTab, folder: FolderLayoutInfo, run: () => void) {
		// In front, so the card is seen (a pane opens on its first tab, which may have no command).
		workspace.layout.revealView(view);
		approvalBar(view.el, folder.repoCommands, {
			run: () => {
				if (!folder.hash) return;
				void api
					.trustFolderLayout(workspace.root.id, folder.hash)
					.then((trusted) => {
						if (trusted) run();
						else toast(".verterm/layout.json が、確かめたあとで変わりました。もう一度開くと、新しい内容を確かめられます。", "error");
					})
					.catch((error) => toast(`コマンドを実行できませんでした: ${error instanceof Error ? error.message : String(error)}`, "error"));
			},
			skip: () => {},
		});
	}

	/** A folder's command (command palette): in a new terminal tab of `workspace`, asked first when it comes from the folder's file. */
	runFolderCommand(workspace: Workspace, command: FolderCommand, folder: FolderLayoutInfo) {
		// Not the tab's start command: a palette run is not part of the layout, and saving it would
		// add a tab that runs it again on every open.
		const view = this.createTerminal(workspace, null, null, null);
		workspace.layout.open(view);
		if (command.source === "personal" || folder.trusted) runIn(view, command.command);
		else this.askToRun(workspace, view, folder, () => runIn(view, command.command));
	}

	/** Open `root` in a new workspace with its own layout, running its commands as startCommands does. */
	openFolderLayout(root: RootInfo, folder: FolderLayoutInfo) {
		if (!folder.layout) return null;
		return this.create(root, folder.layout, folder);
	}

	/**
	 * Write the workspace's terminals (their split, folders and layout commands) as its folder's
	 * layout. A command goes with its terminal only if it ran there: one left unapproved would
	 * otherwise run without a question from the user's own layout.
	 */
	async saveFolderLayout(workspace: Workspace, target: FolderLayoutSource): Promise<boolean> {
		const commands = new Map<string, string | null>();
		for (const view of workspace.layout.views()) {
			if (view.kind === "terminal") commands.set((view as TerminalTab).scrollbackId, ranStartCommand.has(view as TerminalTab) ? (view as TerminalTab).startCommand : null);
		}
		const spec = specFromLayout(workspace.layout.serialize(), workspace.root.path, (id) => (id ? (commands.get(id) ?? null) : null));
		if (!spec) {
			toast("保存するターミナルがありません");
			return false;
		}
		try {
			await api.saveFolderLayout(workspace.root.id, target, spec);
		} catch (error) {
			toast(`レイアウトを保存できませんでした: ${error instanceof Error ? error.message : String(error)}`, "error");
			return false;
		}
		toast(target === "repo" ? "このフォルダーの .verterm/layout.json に保存しました" : "自分用のレイアウト（~/.verterm/layouts.json）に保存しました");
		return true;
	}

	/**
	 * Close a workspace as the user asked to (sidebar button, shortcut): if a
	 * tab has unsaved edits or a running command, the first request only warns,
	 * and a second one within a few seconds closes it anyway, as for tabs.
	 */
	requestClose(workspace: Workspace) {
		const warnings = workspace.layout.closeWarnings();
		if (warnings.length > 0 && !this.closeWarned.has(workspace)) {
			this.closeWarned.add(workspace);
			setTimeout(() => this.closeWarned.delete(workspace), 4000);
			toast(
				warnings.length === 1
					? warnings[0]!
					: `「${workspace.root.name}」に、未保存の変更か実行中のコマンドがあるタブが ${warnings.length} 件あります。もう一度閉じると、まとめて閉じます。`,
			);
			return;
		}
		this.close(workspace);
	}

	/** Close a workspace and everything in it, without asking. */
	close(workspace: Workspace) {
		this.closeWarned.delete(workspace);
		const index = this.list.indexOf(workspace);
		if (index < 0) return;
		this.list.splice(index, 1);
		// Hidden first, while its views are still whole (switchTo would otherwise hide a layout already disposed).
		const wasActive = workspace === this.active;
		if (wasActive) workspace.layout.hide();
		workspace.layout.dispose();
		this.notifications.forget((notice) => notice.owner === workspace);
		if (this.list.length === 0) {
			this.active = null;
			this.create(this.boot.root); // never leave the window empty
		} else if (wasActive) {
			this.active = null; // already hidden above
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

	/** Put a workspace at `index` in the sidebar's order (as it is without it). */
	move(workspace: Workspace, index: number) {
		const from = this.list.indexOf(workspace);
		if (from < 0) return;
		const to = Math.max(0, Math.min(index, this.list.length - 1));
		if (to === from) return;
		this.list.splice(from, 1);
		this.list.splice(to, 0, workspace);
		this.notify();
	}

	cycle(delta: number) {
		const next = (this.list.indexOf(this.current) + delta + this.list.length) % this.list.length;
		this.switchTo(this.list[next]!);
	}

	/**
	 * A workspace for `root`: with the folder's own layout if it has one (its
	 * commands run as startCommands says), else the panes and tabs last used in that folder.
	 */
	async open(root: RootInfo) {
		const folder = await api.folderLayout(root.id).catch(() => null);
		if (folder?.error) toast(`このフォルダーのレイアウトを一部使えません: ${folder.error}`, "error");
		if (folder?.layout) return this.create(root, folder.layout, folder);
		const saved = await api.projectLayout(root.id).catch(() => null);
		return this.create(root, saved ?? undefined);
	}

	/** Ask for a folder and open it as a new workspace. */
	async openFolder() {
		try {
			const { root } = await api.pickFolder();
			if (root) await this.open(root);
		} catch (error) {
			console.error(error);
			toast(`フォルダーを開けませんでした: ${error instanceof Error ? error.message : String(error)}`, "error");
		}
	}

	/**
	 * Open a file tab in the focused pane, or bring it to the front if it is
	 * already open. `at` scrolls to a line once the content is there. `files`:
	 * the folder `path` is relative to, when not the workspace's current one
	 * (a tab opened before the workspace followed a `cd`).
	 */
	openFile(workspace: Workspace, path: string, at?: { line: number; column?: number; length?: number }, files = workspace.files): OpenedFile {
		const jump = (view: TabView) => {
			if (at) view.goToLine?.(at.line, at.column, at.length);
		};
		const existing = workspace.layout.findByKey(fileKey(files.id, path));
		if (existing) {
			workspace.layout.revealView(existing);
			jump(existing);
			return { view: existing, loaded: Promise.resolve() };
		}
		const { view, loaded } = this.createFileView(workspace, path, files);
		this.place(workspace, view);
		void loaded.then(() => {
			jump(view);
			// The editor did not exist yet when the tab was activated: give it the keyboard now.
			if (workspace === this.active && workspace.layout.activeView === view) view.focus?.();
		});
		return { view, loaded };
	}

	/** Why `from` (a file, or a folder and what is in it) may not be moved or renamed now, or null. */
	private moveBlocker(files: RootApi, from: string): string | null {
		const unsaved = this.openUnder(files, from).find(({ view }) => view.dirty);
		// Its edits would stay with the old name (and saving would write that back): save first.
		return unsaved ? `「${unsaved.view.title}」に未保存の変更があります。保存してから移動・名前の変更をしてください` : null;
	}

	/** An absolute path, as one string to compare (with "/" between folders on Windows too). */
	private absolute(rootId: string, relative: string): string | null {
		const root = this.rootPaths.get(rootId);
		if (root === undefined) return null;
		const joined = `${root}/${relative}`;
		// Only on Windows is a backslash a separator: elsewhere it is part of a name.
		return this.boot.platform === "win32" ? joined.replace(/\\/g, "/") : joined;
	}

	/**
	 * The open file tabs, in every workspace, of `from` (of `files`' folder) or of the files in it,
	 * with what follows `from` in their path. Compared as absolute paths: a tab keeps the folder it
	 * was opened from, which may be another than the tree's now (the workspace followed a `cd`).
	 */
	private openUnder(files: RootApi, from: string): { workspace: Workspace; view: TabView; rest: string }[] {
		const target = this.absolute(files.id, from);
		if (target === null) return [];
		return this.list.flatMap((workspace) =>
			workspace.layout.views().flatMap((view) => {
				if (!view.key?.startsWith("file:") || view.path === undefined || !view.rootId) return [];
				const path = this.absolute(view.rootId, view.path);
				return path === target || path?.startsWith(`${target}/`) ? [{ workspace, view, rest: path.slice(target.length) }] : [];
			}),
		);
	}

	/** A file or folder was moved or renamed in the tree: its open file tabs (and those of the files in it) move with it, in the same place. */
	private followMove(files: RootApi, from: string, to: string) {
		const target = this.absolute(files.id, to);
		if (target === null) return;
		for (const { workspace, view, rest } of this.openUnder(files, from)) {
			// Edited while the move was on its way: kept as it is (it tells the file is gone, and offers to save it back).
			if (view.dirty) continue;
			// Reopened in the folder it was opened from (its workspace keeps it, see snapshot), if the new place is
			// still inside it; otherwise in the tree's.
			const own = this.absolute(view.rootId!, "");
			const moved = target + rest;
			const [rootApi, path] = own !== null && moved.startsWith(own) ? [api.forRoot(view.rootId!), moved.slice(own.length)] : [files, to + rest];
			workspace.layout.replaceView(view, this.createFileView(workspace, path, rootApi).view);
		}
	}

	/** Build a file tab and start loading it (the caller puts it in a pane). */
	private createFileView(workspace: Workspace, path: string, files = workspace.files): OpenedFile {
		const view = createFileTab(path, this.viewerContext(workspace, files));
		const loaded = (async () => {
			try {
				await view.reload?.();
			} finally {
				// Even when the first read failed: the watcher only follows tabs with an mtime.
				view.mtimeMs = (await files.stat(path).catch(() => null))?.mtimeMs;
			}
		})();
		loaded.catch(console.error);
		return { view, loaded };
	}

	/** Put a viewer in a pane, keeping the terminal visible if so configured. */
	private place(workspace: Workspace, view: TabView) {
		if (this.boot.config.preview.openBeside) workspace.layout.openAlongsideTerminal(view);
		else workspace.layout.open(view);
	}

	/** Recreate a tab remembered from the previous run. */
	private restoreTab(workspace: Workspace, tab: TabState, withCommands = false): TabView | null {
		switch (tab.kind) {
			case "terminal":
				// Commands come only with the folder's own layout, never from a saved session.
				return this.createTerminal(workspace, tab.cwd, tab.id ?? null, tab.resume ?? null, withCommands ? (tab.command ?? null) : null);
			case "file":
				return this.createFileView(workspace, tab.path).view;
			case "diff": {
				const view = createDiffTab(tab.path, this.viewerContext(workspace));
				void view.reload?.();
				return view;
			}
			case "browser":
				return createBrowserTab(tab.url, this.viewerContext(workspace));
		}
	}

	/** Everything needed to reopen the window as it is now. */
	snapshot(): SessionState["workspaces"] {
		// File tabs are remembered by a path relative to the workspace's folder.
		// After the folder followed a `cd`, tabs opened in the previous folder
		// would be reopened against the new one (a different file of the same
		// name, or none), so they are left out.
		return this.list.map((workspace) => ({
			root: workspace.root.path,
			layout: workspace.layout.serialize((view) => !view.rootId || view.rootId === workspace.root.id),
		}));
	}

	/** Show a file's changes against HEAD. */
	openDiff(workspace: Workspace, path: string): OpenedFile {
		const existing = workspace.layout.findByKey(diffKey(workspace.files.id, path));
		if (existing) {
			workspace.layout.revealView(existing);
			return { view: existing, loaded: existing.reload?.() ?? Promise.resolve() };
		}
		const view = createDiffTab(path, this.viewerContext(workspace));
		this.place(workspace, view);
		const loaded = view.reload?.() ?? Promise.resolve();
		loaded.catch(console.error);
		return { view, loaded };
	}

	/** Show a file's changes within a specific commit. */
	openCommitDiff(workspace: Workspace, commit: string, shortHash: string, path: string): OpenedFile {
		const existing = workspace.layout.findByKey(commitDiffKey(workspace.files.id, commit, path));
		if (existing) {
			workspace.layout.revealView(existing);
			return { view: existing, loaded: existing.reload?.() ?? Promise.resolve() };
		}
		const view = createCommitDiffTab(commit, shortHash, path, this.viewerContext(workspace));
		this.place(workspace, view);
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
		const files = workspace.files;
		const status = await files.gitStatus().catch(() => null);
		if (workspace.files !== files) return; // the workspace moved to another folder meanwhile
		// Nothing changed: leave the tree, the panes and the sidebar as they are.
		if (status !== null && sameJson(status, workspace.git)) return;
		workspace.git = status;
		workspace.gitFailed = status === null;
		workspace.explorer.setGitStatus(status);
		workspace.layout.setGitInfo(status?.repo ? { branch: status.branch, files: status.files.length, insertions: status.insertions, deletions: status.deletions } : null);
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
		// "Waiting for you" outranks "working", which outranks "finished".
		const rank = { waiting: 0, running: 1, done: 2 } as const;
		const reported = terminals.flatMap((terminal) => terminal.status?.agentState ?? []).sort((a, b) => rank[a.state] - rank[b.state])[0];
		return {
			cwd: primary?.cwd ?? null,
			agentState: reported ?? null,
			agent: withAgent?.agent ?? null,
			process: (withAgent ?? primary)?.process ?? null,
			busy: (withAgent ?? primary)?.busy ?? false,
			ports: [...ports].sort((a, b) => a - b),
		};
	}

	/** `files`: the folder the tab was opened from, which stays its own when the workspace follows `cd`. */
	private viewerContext(workspace: Workspace, files = workspace.files): ViewerContext {
		return {
			boot: this.boot,
			files,
			openFile: (target, line) => void this.openFile(workspace, target, line ? { line } : undefined, files),
			changed: (view) => workspace.layout.refresh(view),
			findFile: (target) => workspace.layout.findByKey(fileKey(files.id, target)),
			openBesideOf: async (target, anchor) => {
				const { view, loaded } = this.createFileView(workspace, target, files);
				if (this.boot.config.preview.openBeside) workspace.layout.openBesideOf(view, anchor);
				else workspace.layout.open(view);
				await loaded;
				return view;
			},
		};
	}

	private createTerminal(workspace: Workspace, startDirectory: string | null = null, savedId: string | null = null, savedResume: unknown = null, startCommand: string | null = null): TerminalTab {
		// Per-terminal memo of "is this text a file?" answers, so hovering a
		// screenful of paths does not ask the server over and over.
		const known = new Map<string, Promise<string | null>>();
		const title = workspace.root.display;
		return createTerminalTab(
			this.boot,
			workspace.files,
			title,
			{
				onExit: (view) => workspace.layout.closeView(view),
				resolvePath: (view, text) => {
					const cwd = (view as TerminalTab).status?.cwdPath ?? workspace.root.path;
					const key = `${workspace.root.id}\0${cwd}\0${text}`;
					let answer = known.get(key);
					if (!answer) {
						if (known.size > 500) known.clear();
						answer = this.resolveTerminalPath(workspace, cwd, text);
						known.set(key, answer);
						// A missing file may be created a moment later: do not remember "no" for long.
						void answer.then((found) => {
							if (!found) setTimeout(() => known.delete(key), 3000);
						});
					}
					return answer;
				},
				onOpenPath: (_view, path, line, column) =>
					void this.openFile(workspace, path, line ? { line, column: column ? column - 1 : 0 } : undefined),
				onTitle: (view, title) => workspace.layout.setTitle(view, title),
				onBell: (view) => workspace.layout.markAttention(view, workspace === this.active),
				onNotify: (view, title, body) => this.notice(workspace, view, title, body),
				onStatus: (view, status) => this.onTerminalStatus(workspace, view as TerminalTab, status),
			},
			startDirectory,
			savedId,
			savedResume,
			startCommand,
		);
	}

	/** A notice from a terminal (OSC 9 and the like, or `verterm notify`): unread until looked at. */
	notice(workspace: Workspace, view: TabView, title: string, body: string) {
		if (this.notifications.add(workspace, view, title, body)) {
			workspace.layout.markAttention(view, workspace === this.active);
		}
	}

	/** Set (or with null, clear) a status line of the workspace's sidebar row. */
	setStatus(workspace: Workspace, key: string, text: string | null) {
		if (text === null) workspace.status.delete(key);
		else workspace.status.set(key, text);
		this.notify();
	}

	/** Root-relative path of `text` (as printed in a terminal whose directory is `cwd`) if that file exists. */
	async resolveTerminalPath(workspace: Workspace, cwd: string, text: string): Promise<string | null> {
		// Compare in one canonical form so Windows paths (D:\a\b) work too.
		const absolute = normalizePath(toPosix(isAbsolutePath(text) ? text : `${cwd}/${text}`));
		const root = normalizePath(toPosix(workspace.root.path));
		if (!isInside(absolute, root) || absolute === root) return null;
		const relative = absolute.slice(root.length).replace(/^\/+/, "");
		const info = await workspace.files.stat(relative).catch(() => null);
		return info ? relative : null;
	}

	/** Shell integration: tab titles and the workspace's folder follow `cd`. */
	private onTerminalStatus(workspace: Workspace, terminal: TerminalTab, status: TerminalStatus) {
		if (status.cwd) workspace.layout.setTitle(terminal, status.cwd);
		this.noticeAgentState(workspace, terminal, status.agentState);
		// The workspace's folder (file tree, search, git) is where the shell is:
		// the repository it is in, or else the directory itself, so the tree
		// matches the folder named in the workspace's row. One exception: a
		// folder opened inside a repository stays put while the shell moves
		// around within it.
		const target = status.root;
		if (target && status.cwdPath !== null && terminal === this.primaryTerminal(workspace)) {
			const here = workspace.root.path;
			const settled = target.branch !== null && isInside(here, target.path) && isInside(status.cwdPath, here);
			if (!settled) this.setRoot(workspace, target);
		}
		this.notify();
	}

	/**
	 * An agent that reports (through its hooks) that it finished its turn or
	 * waits for the user goes through the same path as an OSC 9 notification:
	 * a notice, and the dot and ring on that terminal's tab and pane only (none
	 * while the user is looking at it). Once per turn: "waiting" right after
	 * "done" (Claude Code says so after sitting idle) adds nothing, nor does the
	 * same state reported twice in a moment (Codex's Stop hook and its notify
	 * command both end a turn). The same state reported again later is a new
	 * turn: with notify alone, Codex reports "done" after every turn and nothing
	 * in between.
	 */
	private noticeAgentState(workspace: Workspace, terminal: TerminalTab, state: AgentState | null) {
		const before = this.agentStates.get(terminal) ?? null;
		this.agentStates.set(terminal, state && { state: state.state, since: state.since });
		if (!state || state.state === "running" || state.since === before?.since) return;
		if (before?.state === "done" && state.state === "waiting") return;
		if (before?.state === state.state && state.since - before.since < SAME_TURN_MS) return;
		const name = agentTitle(state.agent);
		const body = state.state === "waiting" ? `${name} が入力を待っています` : `${name} の応答が終わりました`;
		if (this.notifications.add(workspace, terminal, "", body)) workspace.layout.markAttention(terminal, workspace === this.active);
	}

	private setRoot(workspace: Workspace, root: RootInfo) {
		if (root.id === workspace.root.id) return;
		workspace.root = root;
		this.rootPaths.set(root.id, root.path);
		workspace.files = api.forRoot(root.id);
		workspace.git = null;
		workspace.gitFailed = false;
		workspace.layout.setGitInfo(null);
		workspace.pullRequest = null;
		workspace.explorer.reset(workspace.files, root.path).catch(console.error);
		this.revealedIn = null; // the tree starts over: select the file in front again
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
			// Only a file of the folder the tree is showing can be selected in it.
			const inTree = front?.rootId === workspace.root.id;
			// Only when what is in front changed: this runs on every status a terminal reports, and
			// revealing the same file again took the selection back from someone walking the tree with the arrow keys.
			const shown = inTree ? (front?.path ?? null) : null;
			if (workspace !== this.revealedIn || shown !== this.revealedPath) {
				this.revealedIn = workspace;
				this.revealedPath = shown;
				void workspace.explorer.reveal(shown);
			}
			if (front && document.hasFocus()) this.notifications.markRead(front);
			this.onChange();
		});
	}
}

/** Type `command` into the terminal once its shell is up. */
/** Terminals whose start command was run (approved, or from the user's own layout): only those are saved with it. */
const ranStartCommand = new WeakSet<TerminalTab>();

function runIn(view: TerminalTab, command: string) {
	if (command === view.startCommand) ranStartCommand.add(view);
	void view.whenReady.then(() => view.send(`${command}\r`)).catch(() => {});
}
