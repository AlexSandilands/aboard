import type { BoardSnapshot, MoveTaskInput, TaskDetail, TaskPrReviewers, TaskSummary } from "@repo/contracts";
import type { QueryClient } from "@tanstack/react-query";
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

/** Finds a task the page has read, as it shows: on the board, among the archived ones or open in its panel. */
export const knownTask = (client: QueryClient) => {
  const tasks = client.getQueryData<BoardSnapshot>(queryKeys.board)?.tasks ?? [];
  const archived = client.getQueryData<TaskSummary[]>(queryKeys.archivedTasks) ?? [];
  return (id: string): TaskSummary | undefined => {
    const byId = (task: TaskSummary) => task.id === id;
    return tasks.find(byId) ?? archived.find(byId) ?? client.getQueryData<TaskDetail>(queryKeys.task(id));
  };
};

/**
 * A task as the server has it, for a save that has to send more than its own change. Events keep the board current. An
 * archived task's list and panel are only read while they are open, so either can be old: it is read for the save.
 */
const savedTask = async (client: QueryClient, id: string): Promise<TaskSummary> =>
  serverCopyOf<BoardSnapshot>(client, queryKeys.board)?.tasks.find((task) => task.id === id) ??
  (await api<TaskDetail>(taskPath(id)));

/** Changes to one task reach the server in the order they were made. */
export const taskOrder = (id: string) => `task:${id}`;

export type MoveVars = MoveTaskInput & { id: string };

/** Where each move puts its task, by the variables it was made with: worked out here at first, then the server's own. */
const placements = new WeakMap<MoveVars, Placement>();

/** Moves a task to a status, a place among its cards or both. */
export function moveTaskWrite(client: QueryClient): Write<MoveVars, TaskSummary> {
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
    save: async ({ id, ...edit }) => {
      const { labels } = await savedTask(client, id);
      return api(taskPath(id), { method: "PATCH", body: { labels: withLabel(labels, edit) } });
    },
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

/** A change to a task's own reviewers, or to what it follows (null, Review PRs' own). */
export type PrReviewersEdit = (current: TaskPrReviewers | null) => TaskPrReviewers | null;
type PrReviewersVars = { id: string; edit: PrReviewersEdit };

/** What each edit was sent as: from then on that is the change, as making the edit twice could remove two reviewers. */
const sentReviewers = new WeakMap<PrReviewersVars, TaskPrReviewers | null>();

/** Changes a task's PR reviewers. The server takes the whole value, so the edit is made to what it has when it is sent. */
export function prReviewersEditWrite(client: QueryClient): Write<PrReviewersVars, TaskDetail> {
  return {
    save: async (vars) => {
      const prReviewers = vars.edit((await savedTask(client, vars.id)).prReviewers ?? null);
      sentReviewers.set(vars, prReviewers);
      return api(taskPath(vars.id), { method: "PATCH", body: { prReviewers } });
    },
    shows: (vars) =>
      shownInTasks(
        new Map([
          [
            vars.id,
            (task) => {
              const sent = sentReviewers.get(vars);
              return { ...task, prReviewers: sent === undefined ? vars.edit(task.prReviewers ?? null) : sent };
            },
          ],
        ]),
        knownTask(client),
      ),
    order: ({ id }) => taskOrder(id),
  };
}
