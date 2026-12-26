import type { BoardSnapshot, MoveTaskInput, TaskDetail, TaskSummary } from "@repo/contracts";
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { snapshotCardRects } from "~/components/board/cardMotion";
import { api } from "~/lib/api";
import { type AtOnce, serverCopyOf } from "./optimistic";
import { queryKeys } from "./queryKeys";
import {
  type LabelEdit,
  movePlacement,
  placementIn,
  type Placement,
  shownInTasks,
  withLabel,
} from "./shownChanges.logic";

/*
 * The writes to a task that take more than their values to save (useAtOnce, docs/features/live-sync.md): apart from the
 * hooks, so that they can be tested against a cache.
 */

type Write<Vars, Result> = Omit<AtOnce<Vars, Result>, "failed">;

const taskPath = (id: string) => `/api/tasks/${encodeURIComponent(id)}`;

const findTask = (read: (key: QueryKey) => unknown) => {
  const tasks = (read(queryKeys.board) as BoardSnapshot | undefined)?.tasks ?? [];
  const archived = (read(queryKeys.archivedTasks) as TaskSummary[] | undefined) ?? [];
  return (id: string): TaskSummary | undefined => {
    const byId = (task: TaskSummary) => task.id === id;
    return tasks.find(byId) ?? archived.find(byId) ?? (read(queryKeys.task(id)) as TaskDetail | undefined);
  };
};

/** Finds a task the page has read, as it shows: on the board, among the archived ones or open in its panel. */
export const knownTask = (client: QueryClient) => findTask((key) => client.getQueryData(key));

/** The same as the server last said, for a save that has to send more than its own change. */
const savedTask = (client: QueryClient) => findTask((key) => serverCopyOf(client, key));

/** Changes to one task reach the server in the order they were made. */
export const taskOrder = (id: string) => `task:${id}`;

export type MoveVars = MoveTaskInput & { id: string };

/** Moves a task to a status, a place among its cards or both. */
export function moveTaskWrite(client: QueryClient): Write<MoveVars, TaskSummary> {
  // Where each move puts its task, by the variables it was made with: worked out here at first, then the server's own.
  const placements = new WeakMap<MoveVars, Placement>();
  return {
    save: async (vars) => {
      const { id, ...input } = vars;
      try {
        const task = await api<TaskSummary>(`${taskPath(id)}/move`, { body: input });
        placements.set(vars, placementIn(task));
        return task;
      } catch (error) {
        // It goes back next, and slides there from where it is now.
        snapshotCardRects(id);
        throw error;
      }
    },
    shows: (vars) => {
      const find = knownTask(client);
      const board = client.getQueryData<BoardSnapshot>(queryKeys.board);
      placements.set(vars, movePlacement(board, find(vars.id), vars, new Date().toISOString()));
      snapshotCardRects();
      return shownInTasks(new Map([[vars.id, (task) => ({ ...task, ...placements.get(vars) })]]), find);
    },
    order: ({ id }) => taskOrder(id),
  };
}

/** Adds or removes one label. The server takes the whole list, so it is built from what it has when this is sent. */
export function labelEditWrite(client: QueryClient): Write<LabelEdit & { id: string }, TaskDetail> {
  return {
    save: ({ id, ...edit }) =>
      api(taskPath(id), { method: "PATCH", body: { labels: withLabel(savedTask(client)(id)?.labels ?? [], edit) } }),
    shows: ({ id, ...edit }) => {
      snapshotCardRects();
      return shownInTasks(
        new Map([[id, (task) => ({ ...task, labels: withLabel(task.labels, edit) })]]),
        knownTask(client),
      );
    },
    order: ({ id }) => taskOrder(id),
  };
}
