import type {
  BoardSnapshot,
  MoveTaskInput,
  TaskDetail,
  TaskPrReviewers,
  TaskStatus,
  TaskSummary,
  UpdateTaskInput,
} from "@repo/contracts";
import type { QueryClient } from "@tanstack/react-query";
import { snapshotCardRects } from "~/components/board/cardMotion";
import {
  editPrReviewers,
  type PrReviewerRows,
  type PrReviewersChange,
  type PrReviewersEdit,
  prReviewerRows,
  prReviewersEdit,
} from "~/components/task/prReviewers.logic";
import { api } from "~/lib/api";
import { gatheredReads } from "./liveSync.logic";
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

/**
 * After a change that can have the board pick a task's machine was saved. Shown at once, it may have had the task's card
 * ask where it would go before the server had it (usePlannedPick).
 */
export function readPicksAfter(
  client: QueryClient,
  { status, projectId, manual }: Pick<UpdateTaskInput, "projectId" | "manual"> & { status?: TaskStatus },
): void {
  if (status === "planned" || projectId !== undefined || manual !== undefined) {
    gatheredReads(client)([queryKeys.plannedPicks]);
  }
}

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
    saved: ({ status }) => readPicksAfter(client, { status }),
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

type PrReviewersVars = { id: string; change: PrReviewersChange };

/** The changes to one task's reviewers that are being saved, made one after another to the rows the server has. */
interface ReviewerLine {
  rows: PrReviewerRows;
  edits: { vars: PrReviewersVars; edit: PrReviewersEdit; sent?: PrReviewerRows }[];
}
const reviewerLines = new WeakMap<QueryClient, Map<string, ReviewerLine>>();

/** Changes a task's PR reviewers. The server takes the whole value, so the edit is made to what it has when it is sent. */
export function prReviewersEditWrite(client: QueryClient): Write<PrReviewersVars, TaskDetail> {
  const lines = reviewerLines.get(client) ?? new Map<string, ReviewerLine>();
  reviewerLines.set(client, lines);
  /** The rows with the edits before `vars` made, or all of them. */
  const rowsBefore = ({ rows, edits }: ReviewerLine, vars?: PrReviewersVars) => {
    const at = edits.findIndex((e) => e.vars === vars);
    return (at < 0 ? edits : edits.slice(0, at)).reduce((now, { edit }) => editPrReviewers(now, edit), rows);
  };
  return {
    save: async (vars) => {
      const line = lines.get(vars.id)!;
      const own = line.edits.find((e) => e.vars === vars)!;
      try {
        // The edits before it are saved or gone by now.
        const rows = prReviewerRows((await savedTask(client, vars.id)).prReviewers ?? null, line.rows);
        // From here on this is the change: making it again to an answer that has it could take two reviewers off.
        own.sent = editPrReviewers(rows, own.edit);
        const task = await api<TaskDetail>(taskPath(vars.id), {
          method: "PATCH",
          body: { prReviewers: own.sent.value },
        });
        line.rows = own.sent;
        return task;
      } finally {
        line.edits = line.edits.filter((e) => e !== own);
        if (line.edits.length === 0) lines.delete(vars.id);
      }
    },
    shows: (vars) => {
      const shown = client.getQueryData<TaskDetail>(queryKeys.task(vars.id)) ?? knownTask(client)(vars.id);
      const value = shown?.prReviewers ?? null;
      const line = lines.get(vars.id) ?? { rows: prReviewerRows(value), edits: [] };
      lines.set(vars.id, line);
      const own: ReviewerLine["edits"][number] = {
        vars,
        edit: prReviewersEdit(vars.change, prReviewerRows(value, rowsBefore(line))),
      };
      line.edits.push(own);
      const change = (current: TaskPrReviewers | null) =>
        (own.sent ?? editPrReviewers(prReviewerRows(current, rowsBefore(line, vars)), own.edit)).value;
      return shownInTasks(
        new Map([[vars.id, (task) => ({ ...task, prReviewers: change(task.prReviewers ?? null) })]]),
        knownTask(client),
      );
    },
    order: ({ id }) => taskOrder(id),
  };
}
