import { dirname, isAbsolute } from "node:path";
import { taskLabel } from "@repo/contracts";
import type { CallNames } from "../hostedRunner.ts";
import { canonicalPath, isInside } from "../sail/worktrees.ts";
import type { Services } from "../services/types.ts";

// Agents on a machine that works for several boards call one address, the runner's own (ADR 0037). A call that names a
// task, a folder or a project of one board's store is that store's; one that names work of several is refused with the
// ids, never guessed, as two boards can both have a #12. A call that names none is the first store's, as before.

/** A store, as the router reads it. */
export interface RoutedStore {
  /** The server's id for its board; null for the first store. */
  boardId: string | null;
  services: Services;
  config: { dbPath: string; worktreesDir: string };
}

export type StoreRoute = { to: "store"; boardId: string | null } | { to: "ambiguous"; message: string };

const inside = (dir: string, path: string): boolean =>
  isAbsolute(path) && isInside(canonicalPath(path), canonicalPath(dir));

/** Whether `path` is the store's: in its folder or worktrees, or in a folder one of its projects is in. */
function hasPath(store: RoutedStore, path: string): boolean {
  if (inside(store.config.worktreesDir, path)) return true;
  // A non-first store keeps everything in its own folder; the first's is the runner's data dir, which holds the rest.
  if (store.boardId !== null && store.config.dbPath !== ":memory:" && inside(dirname(store.config.dbPath), path)) {
    return true;
  }
  return store.services.projects.list().some((p) => p.workspaceRoot !== null && inside(p.workspaceRoot, path));
}

const taskIn = (store: RoutedStore, ref: string): string | null => {
  try {
    return store.services.tasks.resolveId(ref);
  } catch {
    return null;
  }
};

const storeName = (store: RoutedStore): string => (store.boardId ? `board ${store.boardId}` : "the first board");

/**
 * Which store a call that names no board belongs to. Tasks decide first (a folder two boards share says nothing then),
 * then projects, then folders.
 */
export function routeAmongStores(names: CallNames, stores: readonly RoutedStore[]): StoreRoute {
  if (stores.length < 2) return { to: "store", boardId: stores[0]?.boardId ?? null };

  const byTasks = new Set<RoutedStore>();
  for (const ref of names.tasks) {
    const found = stores.flatMap((store) => {
      const id = taskIn(store, ref);
      return id ? [{ store, id }] : [];
    });
    if (found.length > 1) {
      const which = found.map(({ store, id }) => {
        const task = store.services.tasks.summary(id);
        return `"${task.title}" for ${storeName(store)} (id ${id})`;
      });
      const label = taskLabel(found[0]!.store.services.tasks.summary(found[0]!.id));
      return {
        to: "ambiguous",
        message: `CONFLICT: ${label} names a task of each of several boards on this machine: ${which.join(", ")}. Call again with the id of the one you mean.`,
      };
    }
    if (found[0]) byTasks.add(found[0].store);
  }
  const one = (candidates: Set<RoutedStore>, what: string): StoreRoute | null => {
    if (candidates.size === 0) return null;
    if (candidates.size === 1) return { to: "store", boardId: [...candidates][0]!.boardId };
    return {
      to: "ambiguous",
      message:
        `CONFLICT: this call names ${what} of several boards on this machine (${[...candidates].map(storeName).join(", ")}). ` +
        "A call acts on one board: name the task by its id, or make one call for each.",
    };
  };
  const tasks = one(byTasks, "tasks");
  if (tasks) return tasks;
  const projects = one(
    new Set(
      stores.filter((store) => names.projectIds.some((id) => store.services.projects.list().some((p) => p.id === id))),
    ),
    "projects",
  );
  if (projects) return projects;
  const folders = one(new Set(stores.filter((store) => names.paths.some((path) => hasPath(store, path)))), "folders");
  return folders ?? { to: "store", boardId: null };
}
