import { defaultRunGit } from "../../integrations/backup/backup.ts";
import { checkoutRootOf } from "../../services/projects.ts";

/**
 * A folder an agent on this machine names, as Cortex is told of it: its checkout's root (a worktree's main checkout, or
 * the folder itself when it isn't in a repository), and the git remote its `origin` names, if any.
 */
export async function namedFolder(path: string): Promise<{ path: string; origin: string | null }> {
  const origin = await defaultRunGit(["remote", "get-url", "origin"], path).catch(() => null);
  return { path: checkoutRootOf(path), origin: (origin?.code === 0 && origin.stdout.trim()) || null };
}
