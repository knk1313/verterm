// The script a new worktree is prepared with. "New task in a worktree" types
// `~/.verterm/worktree-copy.sh <main folder>` after `git worktree add`: it copies
// the files git ignores (.env and such) that <main folder>/.worktreeinclude names
// into the folder it is run in, which git leaves without them.

import { join } from "node:path";
import { installScript, VERTERM_HOME } from "./verterm-home";

/** Where the script is, as the command names it: src/mainview/new-task.ts. */
const SCRIPT_PATH = join(VERTERM_HOME, "worktree-copy.sh");

// Only files that are both named and ignored: an untracked file someone has yet to
// commit is not carried along. `tar -k` never replaces a file the branch brought.
const SCRIPT = `#!/bin/sh
# Written by verTerm. Usage: worktree-copy.sh <main worktree>
# Copies the ignored files that <main worktree>/.worktreeinclude names into the current folder.
main=$1
to=$(pwd -P)
[ -f "$main/.worktreeinclude" ] || exit 0
cd "$main" || exit 0
[ "$(pwd -P)" = "$to" ] && exit 0
list=$(mktemp) || exit 0
trap 'rm -f "$list"' EXIT
git ls-files -z --others --ignored --exclude-from=.worktreeinclude | git check-ignore -z --stdin > "$list"
if [ ! -s "$list" ]; then
	echo ".worktreeinclude に当てはまる、git が無視しているファイルはありません"
	exit 0
fi
# macOS's tar would add "._" files for extended attributes.
export COPYFILE_DISABLE=1
if tar -cf - --null -T "$list" | tar -xkf - -C "$to"; then
	echo ".worktreeinclude のファイルを $(tr -cd '\\000' < "$list" | wc -c | tr -d ' ') 件コピーしました"
else
	echo ".worktreeinclude のファイルに、コピーできなかったものがあります" >&2
fi
# The task goes on without them.
exit 0
`;

/** Put the script in place. Not on Windows: it is for a POSIX shell, as the command that calls it. */
export async function installWorktreeCopy(path = SCRIPT_PATH) {
	if (process.platform === "win32") return;
	try {
		await installScript(path, SCRIPT);
	} catch (error) {
		console.error("[verterm] could not write the worktree copy script:", error);
	}
}
