import { dirname, isAbsolute } from "node:path";
import { parseTaskNumberRef, taskLabel } from "@repo/contracts";
import type { CallNames } from "../../http/toolCall.ts";
import { messageOf } from "../../integrations/util.ts";
import { isInside } from "../../sail/worktrees.ts";
import type { Services } from "../../services/types.ts";
import { folderLooks, ownFolder, type FolderLooks } from "./folderLooks.ts";

// Agents on a machine that works for several boards call one address, the runner's own (ADR 0038). A call that names a
// task, a folder or a project of one board's store is that store's; one that names work of several is refused with the
// ids, never guessed, as two boards can both have a #12. For a tool call Cortex says which board it is (`chooseBoard`), as
// only it knows which boards run and what each has. `routeAmongStores` is for a Cortex from before that, and for a task's
// REST route: a store of a Cortex keeps no copies (ADR 0042), so which tasks it has is asked of Cortex for its board.

/** A store, as the router reads it. */
export interface RoutedStore {
  /** The server's id for its board; null for the first store. */
  boardId: string | null;
  services: Services;
  config: { dbPath: string; worktreesDir: string };
  /**
   * The task `ref` names on the store's board, asked of Cortex for a store that keeps no copies; null when it names none.
   * Left out, the store's own tasks are looked in.
   */
  findTask?: (ref: string) => Promise<FoundTask | null>;
}

/** A task a reference names, as the refusal of an unclear one shows it. */
export interface FoundTask {
  id: string;
  title: string;
  label: string;
}

type Settled = { to: "store"; boardId: string | null } | { to: "ambiguous"; message: string };

/** `refused`: Cortex couldn't be asked, or answered with a refusal, in `message`. */
export type StoreRoute = Settled | { to: "refused"; message: string };

/** Whether `path`, which was looked up, is in the store's own folder or worktrees. */
function inOwnFolder(store: RoutedStore, path: string, looks: FolderLooks): boolean {
  const inside = (dir: string) => {
    const own = ownFolder(dir, looks);
    return isInside(own.real(path), own.root);
  };
  if (inside(store.config.worktreesDir)) return true;
  // A non-first store keeps everything in its own folder; the first's is the runner's data dir, which holds the rest.
  if (store.boardId !== null && store.config.dbPath !== ":memory:" && inside(dirname(store.config.dbPath))) {
    return true;
  }
  return false;
}

const rootsOf = (store: RoutedStore): string[] => store.services.projects.list().flatMap((p) => p.workspaceRoot ?? []);

/**
 * A store with no Cortex to ask (`findTask`) looks in its own database. A runner working for Cortex always has one, and
 * keeps no tasks (ADR 0042); this is for a store that works for none, where the database is all there is.
 */
const localTask = (store: RoutedStore, ref: string): FoundTask | null => {
  try {
    const task = store.services.tasks.summary(store.services.tasks.resolveId(ref));
    return { id: task.id, title: task.title, label: taskLabel(task) };
  } catch {
    return null;
  }
};

/** The task, null for none, or why the store's board couldn't say: it is then unknown, never "not here". */
const taskIn = async (store: RoutedStore, ref: string): Promise<FoundTask | null | { unknown: string }> => {
  if (!store.findTask) return localTask(store, ref);
  return store.findTask(ref).catch((error: unknown) => ({ unknown: messageOf(error) }));
};

/** Whether the project is one of the store's: its own id, or the id of the board's project it set up here. */
const hasProject = (store: RoutedStore, id: string): boolean =>
  store.services.projects.list().some((p) => p.id === id) ||
  store.services.workingCopies.boardProjects().some((p) => p.boardId === id);

const one = (candidates: ReadonlySet<RoutedStore>, what: string): Settled | null => {
  if (candidates.size === 0) return null;
  if (candidates.size === 1) return { to: "store", boardId: [...candidates][0]!.boardId };
  return {
    to: "ambiguous",
    message:
      `CONFLICT: this call names ${what} that ${candidates.size} boards on this machine have, and a call acts on one ` +
      "board. Name what only the board you mean has: a project by its projectId, or a task by its id. Ask the user if you " +
      "don't know which board it is.",
  };
};

/** The store of the tasks a call names; null when it names none that any of the stores' boards has. */
async function routeByTasks(names: Pick<CallNames, "tasks">, stores: readonly RoutedStore[]): Promise<Settled | null> {
  const byTasks = new Set<RoutedStore>();
  for (const ref of names.tasks) {
    const asked = await Promise.all(stores.map(async (store) => ({ store, answer: await taskIn(store, ref) })));
    const found = asked.flatMap(({ store, answer }) =>
      answer && !("unknown" in answer) ? [{ store, task: answer }] : [],
    );
    const unknown = asked.flatMap(({ store, answer }) => (answer && "unknown" in answer ? [{ store, ...answer }] : []));
    // A number may be a task of a board that didn't answer too; an id is one task, wherever it is found.
    const isNumber = parseTaskNumberRef(ref).length > 0;
    if (unknown.length > 0 && found.length < 2 && (isNumber || found.length === 0)) {
      const which = unknown.map((u) => u.unknown).join(", ");
      return {
        to: "ambiguous",
        message: `CONFLICT: couldn't ask every board on this machine which task ${ref} is, so the call went nowhere: ${which}. Call again once it answers, or name the task by its id.`,
      };
    }
    if (found.length > 1) {
      const which = found.map(({ task }) => `"${task.title}" (id ${task.id})`);
      const { label } = found[0]!.task;
      return {
        to: "ambiguous",
        message: `CONFLICT: ${label} names a task of each of several boards on this machine: ${which.join(", ")}. Call again with the id of the one you mean.`,
      };
    }
    if (found[0]) byTasks.add(found[0].store);
  }
  return one(byTasks, "tasks");
}

const withProject = (names: Pick<CallNames, "projectIds">, stores: readonly RoutedStore[]) =>
  stores.filter((store) => names.projectIds.some((id) => hasProject(store, id)));

/**
 * The stores a path is of: in the store's own folder or worktrees, or in a folder one of its projects is in. The path and
 * the projects' folders are looked up first, as one on a drive that doesn't answer must not hold every agent's call: that
 * one is where it was last seen, else as written.
 */
async function withFolder(
  names: Pick<CallNames, "paths">,
  stores: readonly RoutedStore[],
  looks: FolderLooks,
): Promise<RoutedStore[]> {
  const paths = names.paths.filter((path) => isAbsolute(path));
  if (paths.length === 0) return [];
  await looks.look([...paths, ...stores.flatMap(rootsOf)]);
  const real = paths.map((path) => looks.place(path).real);
  return stores.filter(
    (store) =>
      paths.some((path) => inOwnFolder(store, path, looks)) ||
      rootsOf(store).some((root) => real.some((path) => isInside(path, looks.place(root).real))),
  );
}

/**
 * The stores that have the project a call names, or, for one that names none by its id, the folder: what this machine
 * knows of the board it is for. A project id no store has says nothing here, whatever folder goes with it.
 */
export const matchedStores = async (
  names: Omit<CallNames, "tasks">,
  stores: readonly RoutedStore[],
  looks: FolderLooks = folderLooks,
): Promise<RoutedStore[]> =>
  names.projectIds.length > 0 ? withProject(names, stores) : withFolder(names, stores, looks);

/**
 * Which store a call that names no board belongs to, by what the stores have alone. Tasks decide first (a folder two
 * boards share says nothing then), then projects, then folders. One that names nothing they have is the first store's.
 */
export async function routeAmongStores(
  names: CallNames,
  stores: readonly RoutedStore[],
  looks: FolderLooks = folderLooks,
): Promise<Settled> {
  if (stores.length < 2) return { to: "store", boardId: stores[0]?.boardId ?? null };
  return (
    (await routeByTasks(names, stores)) ??
    one(new Set(withProject(names, stores)), "projects") ??
    one(new Set(await withFolder(names, stores, looks)), "folders") ?? { to: "store", boardId: null }
  );
}
