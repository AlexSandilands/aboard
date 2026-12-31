import { defaultRunGit, type RunGit } from "../../integrations/backup/backup.ts";
import { askGitTop, checkoutRootOf } from "../../services/projects.ts";
import type { GitTop } from "../../services/types.ts";
import { CallNotSentError, TOO_LATE } from "./cortexLink.ts";
import type { FolderGate } from "./folderReads.ts";
import { openProjectFolder } from "./projectFolders.ts";

export interface NamedFolder {
  /** Its checkout's root (a worktree's main checkout), or the folder itself when it isn't in a repository. */
  path: string;
  /** The git remote its `origin` names, if any. */
  origin: string | null;
  /** What git said of its checkout, for finding its project without asking again. */
  gitTop: GitTop;
}

/**
 * A folder an agent on this machine names, as Cortex is told of it. Git is asked without holding the thread, as a folder
 * on a slow disk would keep every other call, and the end of this one's time, waiting; and only once the folder has opened,
 * as starting it in one that doesn't answer would hold the runner: that one is refused (`FolderSilentError`). Once `signal` aborts git is
 * stopped, no more of it is started, and this rejects with `CallNotSentError`.
 */
export async function namedFolder(
  path: string,
  signal?: AbortSignal,
  runGit: RunGit = defaultRunGit,
  gate?: FolderGate,
): Promise<NamedFolder> {
  const assertWanted = () => {
    if (signal?.aborted) throw new CallNotSentError(TOO_LATE);
  };
  assertWanted();
  await openProjectFolder(path, { gate });
  assertWanted();
  const remote = await runGit(["remote", "get-url", "origin"], path, undefined, signal).catch(() => null);
  assertWanted();
  const gitTop = await askGitTop(path, runGit, signal).catch(() => ({ top: undefined }));
  assertWanted();
  return {
    path: checkoutRootOf(path, gitTop),
    origin: (remote?.code === 0 && remote.stdout.trim()) || null,
    gitTop,
  };
}
