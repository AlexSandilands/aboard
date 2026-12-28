import { defaultRunGit, type RunGit } from "../../integrations/backup/backup.ts";
import { checkoutRootOf } from "../../services/projects.ts";

/**
 * A folder an agent on this machine names, as Cortex is told of it: its checkout's root (a worktree's main checkout, or
 * the folder itself when it isn't in a repository), and the git remote its `origin` names, if any. `signal` stops git,
 * and what is then returned is for nobody.
 */
export async function namedFolder(
  path: string,
  signal?: AbortSignal,
  runGit: RunGit = defaultRunGit,
): Promise<{ path: string; origin: string | null }> {
  const origin = await runGit(["remote", "get-url", "origin"], path, undefined, signal).catch(() => null);
  return { path: checkoutRootOf(path), origin: (origin?.code === 0 && origin.stdout.trim()) || null };
}
