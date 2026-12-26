import { ATTENTION_SAIL_KEY, type SailMode, type WhereTarget, type WhereWrite } from "@repo/contracts";
import type {
  DeleteTasksResult,
  AddLinkResult,
  AppSettings,
  AskSettingsInput,
  AskSettingsResult,
  SailConfig,
  SailEngineSettings,
  SailOnMode,
  SailOverview,
  SailRun,
  SailScopeEntry,
  SailStatus,
  BoardSnapshot,
  OrchestrateState,
  CloseTaskInput,
  CreateTaskInput,
  EpicDelivery,
  LinkInput,
  MergePrInput,
  MoveTaskInput,
  InboxNotification,
  NotificationList,
  PlanInput,
  PlanPhase,
  PlanStep,
  PlanStepInput,
  Project,
  ResolveFindingInput,
  ResumeMode,
  ResumeResult,
  ReviewFinding,
  TaskReview,
  SetRunOnInput,
  StartSessionInput,
  StartSessionResult,
  StartT3ThreadInput,
  TaskDetail,
  TaskLink,
  TaskSummary,
  UpdateSailEngineInput,
  UpdateSailSettingInput,
  UpdatedProject,
  UpdateProjectInput,
  UpdateTaskInput,
  ProviderSetting,
} from "@repo/contracts";
import { type QueryClient, useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { api, ApiError } from "~/lib/api";
import { snapshotCardRects } from "~/components/board/cardMotion";
import { epicOpenTasks } from "~/components/task/resolution.logic";
import { toastManager } from "~/components/ui/toast";
import { applyMove, moveWasReverted, rollbackMove } from "./boardReducer";
import { patchServerCopy, serverCopyOf, showAtOnce, shownIn, changeItem, withValues, type Shown } from "./optimistic";
import { queryKeys } from "./queries";
import {
  dismissedFlags,
  restoredFlags,
  type ScopeEdit,
  scopeKeyOf,
  shownScopeEdits,
  shownInTasks,
  shownProjectEdit,
  taskEdit,
  withRead,
} from "./shownChanges.logic";
import { useAtOnce } from "./useAtOnce";
import { settingsWriteOptions } from "./settingsWrites";

/*
 * Mutation hooks. The server pushes every change back over /events, so those that start, send or delete something don't
 * patch the cache themselves: their button shows that it is busy. A switch, a choice or a number shows its new value at
 * once and goes back if it isn't saved (useAtOnce, docs/features/live-sync.md#showing-a-change-at-once).
 */

const enc = encodeURIComponent;

/** Pass `{ silent: true }` when the caller handles errors itself (avoids a duplicate toast). */
export interface MutationOpts {
  silent?: boolean;
  /** The toast's title when it fails, in place of "Something went wrong". */
  errorTitle?: string;
  /** What a loading toast says while it runs, for one from a menu or a toast: what was pressed has closed. */
  doing?: string;
}

function useApiMutation<TVars, TResult>(
  fn: (vars: TVars) => Promise<TResult>,
  opts?: MutationOpts,
  onSuccess?: (result: TResult) => void,
) {
  return useMutation({
    mutationFn: (vars: TVars) => (opts?.doing ? withLoadingToast(opts.doing, () => fn(vars)) : fn(vars)),
    onSuccess,
    onError: (error) => {
      if (opts?.silent) return;
      toastManager.add({
        type: "error",
        title: opts?.errorTitle ?? "Something went wrong",
        description: error instanceof Error ? error.message : String(error),
      });
    },
  });
}

/** Says that something is being done, for what no control on screen can show. */
export async function withLoadingToast<T>(title: string, run: () => Promise<T>): Promise<T> {
  const toast = toastManager.add({ type: "loading", title, timeout: 0 });
  try {
    return await run();
  } finally {
    toastManager.close(toast);
  }
}

/** Finds a task the page has read: on the board, among the archived ones or open in its panel. */
const knownTask = (client: QueryClient) => {
  const tasks = client.getQueryData<BoardSnapshot>(queryKeys.board)?.tasks ?? [];
  const archived = client.getQueryData<TaskSummary[]>(queryKeys.archivedTasks) ?? [];
  return (id: string): TaskSummary | undefined => {
    const byId = (task: TaskSummary) => task.id === id;
    return tasks.find(byId) ?? archived.find(byId) ?? client.getQueryData<TaskDetail>(queryKeys.task(id));
  };
};

/** Changes to one task reach the server in the order they were made. */
const taskOrder = (id: string) => `task:${id}`;

const titleOf = (opts: MutationOpts | undefined, title: string) => (opts?.silent ? null : (opts?.errorTitle ?? title));

/** What the Logbook calls the user, who dismisses a flag from here. */
const THE_USER = "user";

// ── Projects ─────────────────────────────────────────────────────────────

/** Changes a project. Its own settings show at once; its repository, its folder and archiving it once they are done. */
export const useUpdateProject = (opts?: MutationOpts) =>
  useAtOnce<UpdateProjectInput & { id: string }, UpdatedProject>(titleOf(opts, "Couldn't save the project"), () => ({
    save: ({ id, ...input }) => api(`/api/projects/${enc(id)}`, { method: "PATCH", body: input }),
    shows: shownProjectEdit,
    order: ({ id }) => `project:${id}`,
    // Keyed by its repository, but its folder isn't the checkout: nothing else says so until a task has nowhere to run.
    saved: ({ title, note }) => {
      if (note) toastManager.add({ type: "info", title: `${title} is known by its repository now`, description: note });
    },
  }));
/** The General project, unarchived or made again when needed. */
export const useGeneralProject = (opts?: MutationOpts) =>
  useApiMutation(() => api<Project>("/api/projects/general", { method: "POST", body: {} }), opts);
/** Saves a new order of every project. */
export const useReorderProjects = (opts?: MutationOpts) =>
  useAtOnce<string[], void>(titleOf(opts, "Couldn't save the order"), () => ({
    save: (ids) => api("/api/projects/reorder", { body: { ids } }),
    shows: (ids) => [
      shownIn<BoardSnapshot>(queryKeys.board, (board) => {
        const byId = new Map(board.projects.map((p) => [p.id, p]));
        const ordered = ids.flatMap((id) => byId.get(id) ?? []);
        return { ...board, projects: [...ordered, ...board.projects.filter((p) => !ids.includes(p.id))] };
      }),
    ],
    order: () => "projects",
  }));
export const useDeleteProject = (opts?: MutationOpts) =>
  useApiMutation((id: string) => api<void>(`/api/projects/${enc(id)}`, { method: "DELETE" }), opts);

// ── Tasks ────────────────────────────────────────────────────────────────

export const useCreateTask = (opts?: MutationOpts) =>
  useApiMutation((input: CreateTaskInput) => api<TaskDetail>("/api/tasks", { body: input }), opts);
/** Runs a failed import again; the server's events show it pending. */
export const useRetryImport = (opts?: MutationOpts) =>
  useApiMutation(
    (taskId: string) => api<TaskSummary>(`/api/tasks/${enc(taskId)}/import/retry`, { method: "POST", body: {} }),
    opts,
  );
/** Dismisses an agent's request for attention. */
export const useDismissAttentionRequest = (opts?: MutationOpts) =>
  useAtOnce<string, TaskSummary>(titleOf(opts, "Couldn't dismiss it"), (client) => ({
    save: (taskId) => api(`/api/tasks/${enc(taskId)}/attention-request`, { method: "DELETE" }),
    shows: (taskId) =>
      shownInTasks(
        new Map([
          [
            taskId,
            (task) => ({
              ...task,
              attentionRequest: null,
              attention: task.attention.filter((flag) => flag.kind !== "agent_request"),
            }),
          ],
        ]),
        knownTask(client),
      ),
    order: taskOrder,
  }));
/**
 * Dismisses one attention flag of a task by its reason's key, or with no key all of them. A flag stays hidden while
 * the state that raised it stands.
 */
export const useDismissAttention = (opts?: MutationOpts) =>
  useAtOnce<{ taskId: string; key?: string }, TaskSummary>(titleOf(opts, "Couldn't dismiss it"), (client) => ({
    save: ({ taskId, key }) =>
      api(`/api/tasks/${enc(taskId)}/attention/dismissals`, { body: key === undefined ? {} : { key } }),
    shows: ({ taskId, key }) =>
      shownInTasks(new Map([[taskId, dismissedFlags(key, THE_USER, new Date().toISOString())]]), knownTask(client)),
    order: ({ taskId }) => taskOrder(taskId),
  }));
/** Shows a dismissed flag again, or with no key every dismissed flag of the task. */
export const useRestoreAttention = (opts?: MutationOpts) =>
  useAtOnce<{ taskId: string; key?: string }, TaskSummary>(titleOf(opts, "Couldn't restore it"), (client) => ({
    save: ({ taskId, key }) =>
      api(`/api/tasks/${enc(taskId)}/attention/dismissals${key ? `?key=${enc(key)}` : ""}`, { method: "DELETE" }),
    shows: ({ taskId, key }) => shownInTasks(new Map([[taskId, restoredFlags(key)]]), knownTask(client)),
    order: ({ taskId }) => taskOrder(taskId),
  }));

/** The edits that move a card or change its size: the board slides the cards from where they are now. */
const MOVES_CARDS = ["title", "labels", "priority", "projectId", "epicId", "archived"] as const;

const taskEditWrite = (client: QueryClient, opts?: MutationOpts) => ({
  save: ({ id, ...input }: UpdateTaskInput & { id: string }) => {
    const send = () => api<TaskDetail>(`/api/tasks/${enc(id)}`, { method: "PATCH", body: input });
    // Its tasks can be in the way, so an epic isn't shown as archived or moved before it is (`taskEdit`).
    const doing = input.projectId
      ? "Moving the epic…"
      : input.archived === undefined
        ? null
        : input.archived
          ? "Archiving the epic…"
          : "Unarchiving the epic…";
    if (opts?.silent || !doing || knownTask(client)(id)?.kind !== "epic") return send();
    return withLoadingToast(doing, send);
  },
  shows: (input: UpdateTaskInput & { id: string }) => {
    const find = knownTask(client);
    if (MOVES_CARDS.some((key) => input[key] !== undefined)) snapshotCardRects();
    return shownInTasks(taskEdit(input, find, new Date().toISOString()), find);
  },
  order: ({ id }: { id: string }) => taskOrder(id),
});

export const useUpdateTask = (opts?: MutationOpts) =>
  useAtOnce(titleOf(opts, "Couldn't save the task"), (client) => taskEditWrite(client, opts));

/** Sets an epic's delivery; switching to integration makes its branch on origin first, so it can take a moment. */
export const useSetEpicDelivery = (epicId: string, opts?: MutationOpts) =>
  useApiMutation(
    (delivery: EpicDelivery) =>
      api<TaskDetail>(`/api/tasks/${enc(epicId)}/delivery`, { method: "PUT", body: { delivery } }),
    opts,
  );
/**
 * Sets where a task runs: a connected machine's id, `here`, or null to follow its project (contracts runOn.ts). With
 * `handOver` (the task panel's pick) a started task no machine has goes to that machine now, `approving` being the task's
 * version as shown, which a start needs from its owner.
 */
export const useSetRunOn = (taskId: string, opts?: MutationOpts) =>
  useAtOnce<SetRunOnInput, TaskDetail>(titleOf(opts, "Couldn't change where it runs"), (client) => ({
    save: (body) => api(`/api/tasks/${enc(taskId)}/run-on`, { method: "PUT", body }),
    // A hand-over starts the task there, which shows once it has.
    shows: ({ runOn, handOver }) =>
      handOver ? [] : shownInTasks(new Map([[taskId, (task) => ({ ...task, runOn })]]), knownTask(client)),
    order: () => taskOrder(taskId),
    // A Backlog task's launch options are its machine's (ADR 0020): an open hand-off window loads them again.
    saved: () => {
      void client.invalidateQueries({ queryKey: queryKeys.t3LaunchOptions(taskId) });
      void client.invalidateQueries({ queryKey: queryKeys.sessionLaunchOptions(taskId) });
    },
  }));
/** Moves a held task to another machine, which goes on from what the old one pushed (fleet.md#reassigning-a-task). */
export const useReassign = (taskId: string, opts?: MutationOpts) =>
  useApiMutation(
    (machineId: string) => api<TaskDetail>(`/api/tasks/${enc(taskId)}/reassign`, { body: { machineId } }),
    opts,
  );
/**
 * Hands a task nobody holds to a machine now (fleet.md#held-tasks): the offer on a stuck PR's flag.
 * `approving`: the task's version as shown, which a start needs from its owner.
 */
export const useHandOver = (taskId: string, opts?: MutationOpts) =>
  useApiMutation(
    ({ machineId, approving }: { machineId: string; approving?: string | undefined }) =>
      api<TaskDetail>(`/api/tasks/${enc(taskId)}/hold`, {
        method: "POST",
        body: { machineId, ...(approving ? { approving } : {}) },
      }),
    opts,
  );
/**
 * Takes a started task back from the machine holding it; the machine keeps no copy, so nothing comes back from it.
 * `force` doesn't wait on a run there when the machine can't be reached. The server refuses while a run for the task is
 * going on one that answers; the caller shows why.
 */
export const usePullBack = (taskId: string, opts?: MutationOpts) =>
  useApiMutation(
    (force: boolean) =>
      api<TaskDetail>(`/api/tasks/${enc(taskId)}/pull-back`, { method: "POST", body: force ? { force } : {} }),
    opts,
  );
/**
 * Marks an integration epic merged into the default branch, for when no PR the board watches shows it. A move to Done is
 * how the server takes it, and only once all the epic's tasks are Done; the board updates from its event.
 */
export const useMarkEpicMerged = (epicId: string, opts?: MutationOpts) =>
  useApiMutation(() => api<TaskSummary>(`/api/tasks/${enc(epicId)}/move`, { body: { status: "done" } }), opts);
// ── Labels ───────────────────────────────────────────────────────────────

/** Replaces a task's labels: each call sends the whole list, so they reach the server in order as every edit does. */
export function useSetTaskLabels(taskId: string) {
  const update = useAtOnce("Couldn't update the labels", (client) => taskEditWrite(client));
  const { mutate: save } = update;
  const mutate = useCallback((labels: string[]) => save({ id: taskId, labels }), [save, taskId]);
  return { ...update, mutate };
}

/** Sets a label's colour override, or clears it with `hue: null`. */
export const useSetLabelColor = (opts?: MutationOpts) =>
  useAtOnce<{ label: string; hue: number | null }, Record<string, number>>(
    titleOf(opts, "Couldn't change the label colour"),
    () => ({
      save: ({ label, hue }) =>
        hue === null
          ? api(`/api/labels/${enc(label)}/color`, { method: "DELETE" })
          : api(`/api/labels/${enc(label)}/color`, { method: "PUT", body: { hue } }),
      shows: ({ label, hue }) => [
        shownIn<BoardSnapshot>(queryKeys.board, (board) => {
          const { [label]: _previous, ...rest } = board.labelColors;
          return { ...board, labelColors: hue === null ? rest : { ...rest, [label]: hue } };
        }),
      ],
      order: ({ label }) => `label:${label}`,
    }),
  );

/**
 * Moves tasks to the trash: one through DELETE (with its epic's tasks when `withTasks`), several in one bulk write.
 * Resolves with the ids that went, for Undo.
 */
export const useDeleteTasks = (opts?: MutationOpts) =>
  useApiMutation(
    ({ ids, withTasks }: { ids: readonly string[]; withTasks?: boolean }) =>
      ids.length === 1
        ? api<DeleteTasksResult>(`/api/tasks/${enc(ids[0]!)}${withTasks ? "?withTasks=1" : ""}`, { method: "DELETE" })
        : api<DeleteTasksResult>("/api/tasks/bulk-delete", { body: { tasks: ids } }),
    opts,
  );
/** Brings tasks back out of the trash (Undo, or Settings → Tasks → Recently deleted). */
export const useRestoreTasks = (opts?: MutationOpts) =>
  useApiMutation(
    (ids: readonly string[]) => api<{ restored: string[] }>("/api/tasks/restore", { body: { tasks: ids } }),
    opts,
  );
/** Removes trashed tasks for good (Settings → Tasks → Recently deleted → Delete now). */
export const usePurgeTasks = (opts?: MutationOpts) =>
  useApiMutation((ids: readonly string[]) => api<void>("/api/tasks/trash/purge", { body: { tasks: ids } }), opts);
/** Closes a task as done by / duplicate of another task, or won't do. Named apart from the panel's useCloseTask. */
export const useResolveTask = (opts?: MutationOpts) =>
  useAtOnce<CloseTaskInput & { id: string }, TaskDetail>(titleOf(opts, "Couldn't close the task"), (client) => ({
    save: ({ id, ...input }) => {
      const send = () => api<TaskDetail>(`/api/tasks/${enc(id)}/close`, { body: input });
      const find = knownTask(client);
      const tasks = client.getQueryData<BoardSnapshot>(queryKeys.board)?.tasks ?? [];
      // Only an epic with open tasks has a window that shows it is busy.
      const fromMenu = input.resolution === "wont_do" && find(id)?.kind === "epic" && !epicOpenTasks(tasks, id).length;
      return fromMenu && !opts?.silent ? withLoadingToast("Closing the epic…", send) : send();
    },
    // Won't do is a menu's choice, so it shows at once. One closed by another task waits in its window, and an epic
    // closes its open tasks too.
    shows: ({ id, resolution }) => {
      const find = knownTask(client);
      if (resolution !== "wont_do" || find(id)?.kind === "epic") return [];
      snapshotCardRects();
      // The time as well, as `optimisticMove` does: Done is sorted by it.
      const now = new Date().toISOString();
      const closed = { status: "done", resolution, resolvedBy: null, statusChangedAt: now, updatedAt: now } as const;
      return shownInTasks(new Map([[id, (task) => ({ ...task, ...closed })]]), find);
    },
    order: ({ id }) => taskOrder(id),
  }));
/**
 * Reopens a closed epic. Its status then follows its tasks, which the server works out, so the card isn't moved
 * optimistically: any status but Done reopens it, and the epic's event puts the card where it belongs.
 */
export const useReopenEpic = (opts?: MutationOpts) =>
  useApiMutation(
    // Its menu has closed, so nothing is left there to show that it is busy.
    ({ id }: { id: string }) =>
      withLoadingToast("Reopening the epic…", () =>
        api<TaskSummary>(`/api/tasks/${enc(id)}/move`, { body: { status: "backlog" } }),
      ),
    opts,
  );
export const useAddNote = (opts?: MutationOpts) =>
  useApiMutation(
    ({ taskId, text }: { taskId: string; text: string }) =>
      api<unknown>(`/api/tasks/${enc(taskId)}/notes`, { body: { text } }),
    opts,
  );

type MoveVars = MoveTaskInput & { id: string };

/**
 * Moves a task (status and/or order). `mutate` and `mutateAsync` write the optimistic move
 * synchronously, so a dropped card renders in its new slot in the same commit that ends the drag and
 * the drop animation lands there. A failed move slides the card back. PLAN_REQUIRED errors are NOT
 * toasted here: check `isPlanRequired(error)` in onError and offer to write a plan. `silent` skips the error toast
 * for a caller that reports failures itself (the card menu's bulk move).
 */
export function useMoveTask(opts?: MutationOpts) {
  const queryClient = useQueryClient();
  // Each move's task before and after the optimistic write, keyed by the variables object.
  const [moves] = useState(
    () => new WeakMap<MoveVars, { original: TaskSummary; moved: TaskSummary; detail: ReturnType<typeof showAtOnce> }>(),
  );
  const mutation = useMutation({
    mutationFn: ({ id, ...input }: MoveVars) => api<TaskSummary>(`/api/tasks/${enc(id)}/move`, { body: input }),
    onMutate: async (vars) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.board });
      // Cancelling a board fetch restores the cache from before the fetch, and a fetch that
      // landed meanwhile has the old position too: write the move again if it was undone.
      const move = moves.get(vars);
      const board = queryClient.getQueryData<BoardSnapshot>(queryKeys.board);
      if (board && move && moveWasReverted(board, move.original))
        patchServerCopy<BoardSnapshot>(queryClient, queryKeys.board, (current) => applyMove(current, vars));
    },
    onSuccess: (_task, vars) => moves.get(vars)?.detail.saved(),
    onError: (error, vars) => {
      const move = moves.get(vars);
      if (move) {
        move.detail.failed();
        snapshotCardRects(move.original.id);
        patchServerCopy<BoardSnapshot>(queryClient, queryKeys.board, (board) =>
          rollbackMove(board, move.original, move.moved),
        );
      }
      if (!isPlanRequired(error) && !opts?.silent) {
        toastManager.add({
          type: "error",
          title: "Couldn't move task",
          description: error instanceof Error ? error.message : String(error),
        });
      }
    },
  });
  const writeOptimistic = useCallback(
    (vars: MoveVars) => {
      const board = queryClient.getQueryData<BoardSnapshot>(queryKeys.board);
      const original = board?.tasks.find((t) => t.id === vars.id);
      if (!board || !original) return;
      const now = new Date().toISOString();
      const moved = applyMove(board, vars, now).tasks.find((t) => t.id === vars.id);
      snapshotCardRects();
      if (moved) {
        // An open task's panel reads its status from the detail.
        const { status, resolution, resolvedBy } = moved;
        const inDetail = shownIn<TaskDetail>(queryKeys.task(vars.id), (d) => ({
          ...d,
          status,
          resolution,
          resolvedBy,
        }));
        moves.set(vars, { original, moved, detail: showAtOnce(queryClient, [inDetail]) });
      }
      patchServerCopy<BoardSnapshot>(queryClient, queryKeys.board, (current) => applyMove(current, vars, now));
    },
    [queryClient, moves],
  );
  const { mutate: baseMutate, mutateAsync: baseMutateAsync } = mutation;
  const mutate = useCallback<typeof baseMutate>(
    (vars, options) => {
      writeOptimistic(vars);
      baseMutate(vars, options);
    },
    [writeOptimistic, baseMutate],
  );
  const mutateAsync = useCallback<typeof baseMutateAsync>(
    (vars, options) => {
      writeOptimistic(vars);
      return baseMutateAsync(vars, options);
    },
    [writeOptimistic, baseMutateAsync],
  );
  return { ...mutation, mutate, mutateAsync };
}

export function isPlanRequired(error: unknown): boolean {
  return error instanceof ApiError && error.code === "PLAN_REQUIRED";
}

// ── Local review ─────────────────────────────────────────────────────────

/** Opens a round past the limit (the user asked); the server refuses while no machine holds the task. */
export const useStartReview = (opts?: MutationOpts) =>
  useApiMutation((taskId: string) => api<TaskReview>(`/api/tasks/${enc(taskId)}/reviews`, { body: {} }), opts);
export const useResolveFinding = (opts?: MutationOpts) =>
  useAtOnce<ResolveFindingInput & { taskId: string; finding: string }, ReviewFinding>(
    titleOf(opts, "Couldn't change the finding"),
    () => ({
      save: ({ taskId, finding, ...input }) =>
        api(`/api/tasks/${enc(taskId)}/findings/${enc(finding)}`, { method: "PATCH", body: input }),
      shows: ({ taskId, finding, status, note }) => [
        shownIn<TaskDetail>(queryKeys.task(taskId), (detail) => ({
          ...detail,
          reviews: detail.reviews.map((review) => ({
            ...review,
            findings: changeItem(review.findings, finding, (f) =>
              withValues(f, { status, resolutionNote: status === "open" ? null : note }),
            ),
          })),
        })),
      ],
      order: ({ taskId }) => taskOrder(taskId),
    }),
  );

/** The loop prompt (or, after a board review, the fix instructions) to paste into any agent session. */
export const fetchReviewPrompt = async (taskId: string): Promise<string> =>
  (await api<{ prompt: string }>(`/api/tasks/${enc(taskId)}/review-prompt`)).prompt;

// ── Plans ────────────────────────────────────────────────────────────────

export const useSetPlan = (opts?: MutationOpts) =>
  useApiMutation(
    ({ taskId, plan }: { taskId: string; plan: PlanInput }) =>
      api<TaskDetail>(`/api/tasks/${enc(taskId)}/plan`, { method: "PUT", body: plan }),
    opts,
  );
export const useAddPhase = (opts?: MutationOpts) =>
  useApiMutation(
    ({ taskId, title, afterPhaseId }: { taskId: string; title: string; afterPhaseId?: string }) =>
      api<PlanPhase>(`/api/tasks/${enc(taskId)}/phases`, { body: { title, afterPhaseId } }),
    opts,
  );
export const useAddSteps = (opts?: MutationOpts) =>
  useApiMutation(
    ({ phaseId, steps, afterStepId }: { phaseId: string; steps: PlanStepInput[]; afterStepId?: string }) =>
      api<PlanStep[]>(`/api/phases/${enc(phaseId)}/steps`, { body: { steps, afterStepId } }),
    opts,
  );
/**
 * A change to a task's plan or links: `send` saves it and `show` is what it does to the task. The caller gives both, as
 * it has the plan it is made to.
 */
export const useTaskPartEdit = (taskId: string) =>
  useAtOnce<{ send: () => Promise<unknown>; show: (detail: TaskDetail) => TaskDetail }, unknown>(
    "Couldn't save the change",
    () => ({
      save: ({ send }) => send(),
      shows: ({ show }) => [shownIn<TaskDetail>(queryKeys.task(taskId), show)],
      order: () => taskOrder(taskId),
    }),
  );

// ── Links ────────────────────────────────────────────────────────────────

export const useAddLink = (opts?: MutationOpts) =>
  useApiMutation(async ({ taskId, ...input }: LinkInput & { taskId: string }) => {
    const link = await api<AddLinkResult>(`/api/tasks/${enc(taskId)}/links`, { body: input });
    // The link is in; the warning says what the server couldn't check (e.g. that a T3 thread exists).
    if (link.warning) toastManager.add({ type: "warning", title: "Link added", description: link.warning });
    return link;
  }, opts);
export const useStartT3Thread = (opts?: MutationOpts) =>
  useApiMutation(
    ({ taskId, ...input }: StartT3ThreadInput & { taskId: string }) =>
      api<TaskLink>(`/api/tasks/${enc(taskId)}/t3-thread`, { body: input }),
    opts,
  );
/** Starts a Claude Code or Copilot CLI session on a task in a terminal; the link arrives over SSE. */
export const useStartSession = (opts?: MutationOpts) =>
  useApiMutation(
    ({ taskId, ...input }: StartSessionInput & { taskId: string }) =>
      api<StartSessionResult>(`/api/tasks/${enc(taskId)}/sessions`, { body: input }),
    opts,
  );
/** Reads a link now. An unchanged PR sends no event, so the task is refetched for its new `syncedAt` ("checked Ns ago"). */
export const useRefreshLink = (opts?: MutationOpts) => {
  const queryClient = useQueryClient();
  return useApiMutation(async (linkId: string) => {
    const link = await api<TaskLink>(`/api/links/${enc(linkId)}/refresh`, { body: {} });
    void queryClient.invalidateQueries({ queryKey: queryKeys.task(link.taskId) });
    return link;
  }, opts);
};
/** Merges a PR, or turns auto-merge on or off. The snapshot and any move to Done arrive over SSE. */
export const useMergePr = (opts?: MutationOpts) =>
  useApiMutation(
    ({ linkId, ...input }: MergePrInput & { linkId: string }) =>
      api<TaskLink>(`/api/links/${enc(linkId)}/merge`, { body: input }),
    opts,
  );
/**
 * Opens an agent session in a terminal. A running session comes back as a CONFLICT ApiError carrying its status;
 * a terminal that won't start comes back as `launched: false` with the command to copy.
 */
export const useResumeSession = (opts?: MutationOpts) =>
  useApiMutation(
    ({ linkId, ...input }: { linkId: string; mode: ResumeMode; force?: boolean }) =>
      api<ResumeResult>(`/api/links/${enc(linkId)}/resume`, { body: input }),
    opts,
  );

// ── Settings ─────────────────────────────────────────────────────────────

/** Asks the settings a question in plain words. A failed run is a reply (`ok: false`), not an error. */
export function useAskSettings() {
  return useMutation({
    mutationFn: (input: AskSettingsInput) =>
      api<AskSettingsResult>("/api/settings/ask", { method: "POST", body: input }),
  });
}

/** Saves settings, optimistically and in order (settingsWriteOptions). `errorTitle` heads the toast a failure shows. */
export function useUpdateSettings(errorTitle = "Couldn't save settings") {
  const queryClient = useQueryClient();
  return useMutation(
    settingsWriteOptions(
      queryClient,
      (input) => api<AppSettings>("/api/settings", { method: "PATCH", body: input }),
      (error) => toastManager.add({ type: "error", title: errorTitle, description: error.message }),
    ),
  );
}

/**
 * Changes the added providers. The server replaces the whole list, so `change` is a function from the latest list to
 * the new one, applied to the cache when it's called: that already holds every earlier edit (writes are optimistic), so
 * a quick second edit (switching two providers on in a row) builds on the first instead of undoing it. Other windows'
 * changes arrive as providers.changed.
 */
export function useUpdateProviders() {
  const queryClient = useQueryClient();
  const update = useUpdateSettings("Couldn't save the providers");
  const { mutate: save } = update;
  const mutate = useCallback(
    (change: (current: ProviderSetting[]) => ProviderSetting[]) => {
      const current = queryClient.getQueryData<AppSettings>(queryKeys.settings)?.providers ?? [];
      save({ providers: change(current) });
    },
    [queryClient, save],
  );
  return { mutate, isPending: update.isPending };
}

// ── Sail ────────────────────────────────────────────────────────────

/** An automation's changes reach the server in the order they were made, as each sends its whole config at a scope. */
const sailScopeOrder = (automation: string) => `sail-scope:${automation}`;

/**
 * Sets one automation's mode and/or config at the board (`projectId` null), a project, or one of its epics
 * (`epicId`). The server replaces a scope's whole config, so `config` is a function from the config as it is to the new
 * one, and is applied to what the server has when the change is sent. Built from what the component last rendered, a
 * quick second edit would undo the first.
 */
export function useSetSailScope(projectId: string | null, onRejected?: () => void, epicId?: string) {
  const target: WhereTarget =
    projectId === null
      ? { kind: "board" }
      : epicId
        ? { kind: "epic", id: epicId, projectId }
        : { kind: "project", id: projectId };
  const set = useAtOnce<
    { automation: string; mode?: SailMode; config?: (current: SailConfig) => SailConfig },
    SailScopeEntry[]
  >("Couldn't save the Sail setting", (client) => ({
    save: ({ automation, mode, config }) => putScope(client, target, automation, mode, config),
    shows: ({ automation, mode, config }) => shownScopes(client, automation, [{ target, mode, config }]),
    order: ({ automation }) => sailScopeOrder(automation),
    // A board or project change moves what everything below it inherits.
    saved: () => void client.invalidateQueries({ queryKey: queryKeys.sailScopeAll }),
  }));
  const { mutateAsync } = set;
  const mutate = useCallback(
    (vars: Parameters<typeof mutateAsync>[0]) => void mutateAsync(vars).catch(() => onRejected?.()),
    [mutateAsync, onRejected],
  );
  return { ...set, mutate };
}

/** What an edit does at one scope: its mode (unset keeps it) and config keys (undefined removes a key), saved together. */
export interface WhereScopeWrite {
  target: WhereTarget;
  mode?: SailMode;
  config?: Record<string, unknown>;
}

const whereScopePath = (target: WhereTarget) =>
  target.kind === "board"
    ? "board"
    : target.kind === "project"
      ? `projects/${enc(target.id)}`
      : `projects/${enc(target.projectId)}/epics/${enc(target.id)}`;

/** One PUT of a scope's switch and config for an automation: `config` changes the one the server has. */
function putScope(
  client: QueryClient,
  target: WhereTarget,
  automation: string,
  mode: SailMode | undefined,
  config: ((current: SailConfig) => SailConfig) | undefined,
) {
  const saved = serverCopyOf<SailScopeEntry[]>(client, scopeKeyOf(target))?.find((e) => e.automation === automation);
  const body: UpdateSailSettingInput = { mode, config: config?.(saved?.config ?? {}) };
  return api<SailScopeEntry[]>(`/api/sail/${whereScopePath(target)}/${enc(automation)}`, { method: "PUT", body });
}

/** Shows changes to an automation's scopes in every scope that is loaded (see `shownScopeEdits`). */
function shownScopes(client: QueryClient, automation: string, edits: readonly ScopeEdit[]): Shown[] {
  const loaded = client
    .getQueryCache()
    .findAll({ queryKey: queryKeys.sailScopeAll })
    .flatMap(({ queryKey: [, id, epicId] }): WhereTarget[] => {
      if (typeof id !== "string" || id === queryKeys.sailModes[1]) return [];
      return [typeof epicId === "string" ? { kind: "epic", id: epicId, projectId: id } : { kind: "project", id }];
    });
  return shownScopeEdits(
    automation,
    edits,
    loaded,
    (target) => client.getQueryData<SailScopeEntry[]>(scopeKeyOf(target)),
    client.getQueryData<SailOverview>(queryKeys.sail)?.automations.find((a) => a.key === automation)?.defaults ?? {},
  );
}

/**
 * Saves the scope writes an edit in the Where it runs widget came to (see `sailWhere.ts` in contracts), one PUT
 * each, in order. A scope's mode and config go in one PUT, and config keys merge over the scope's latest saved config
 * (the server replaces it whole), as `useSetSailScope` does. If one is refused the ones before it stay: what the server
 * kept is read again.
 */
export function useApplyWhere(automation: string) {
  const patched =
    (keys: Record<string, unknown>) =>
    (config: SailConfig): SailConfig =>
      Object.fromEntries(Object.entries({ ...config, ...keys }).filter(([, value]) => value !== undefined));
  return useAtOnce<ReadonlyArray<WhereScopeWrite>, void>("Couldn't save where it runs", (client) => ({
    save: async (writes) => {
      for (const { target, mode, config } of writes) {
        await putScope(client, target, automation, mode, config && patched(config));
      }
    },
    shows: (writes) =>
      shownScopes(
        client,
        automation,
        writes.map(({ target, mode, config }) => ({ target, mode, config: config && patched(config) })),
      ),
    order: () => sailScopeOrder(automation),
    saved: () => void client.invalidateQueries({ queryKey: queryKeys.sailScopeAll }),
  }));
}

/**
 * Switches several automations on, or into Preview, one after another: the server has no batch. They don't depend on
 * each other, so when one is refused the rest still go on, and the error says which.
 */
export function useTurnOnAutomations() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      changes,
    }: {
      changes: ReadonlyArray<{ automation: string; title: string; writes: ReadonlyArray<WhereWrite> }>;
      mode: SailOnMode;
    }) => {
      const failed: string[] = [];
      for (const { automation, title, writes } of changes) {
        try {
          for (const { target, mode } of writes) {
            await api<SailScopeEntry[]>(`/api/sail/${whereScopePath(target)}/${enc(automation)}`, {
              method: "PUT",
              body: { mode } satisfies UpdateSailSettingInput,
            });
          }
        } catch (error) {
          failed.push(`${title}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (failed.length > 0) throw new Error(failed.join("\n"));
    },
    onSuccess: (_result, { changes, mode }) =>
      toastManager.add({
        type: "success",
        title: `${changes.length} ${changes.length === 1 ? "automation" : "automations"} ${mode === "on" ? "on" : "in Preview"}`,
      }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.sailScopeAll }),
    onError: (error) =>
      toastManager.add({
        type: "error",
        title: "Couldn't switch everything on",
        description: error instanceof Error ? error.message : String(error),
      }),
  });
}

/** Updates the engine's limit and the defaults for agent runs. */
export const useUpdateSailEngine = () =>
  useAtOnce<UpdateSailEngineInput, SailEngineSettings>("Couldn't save the Sail limits", () => ({
    save: (input) => api("/api/sail/engine", { method: "PATCH", body: input }),
    shows: ({ agentDefaults, ...limits }) => [
      shownIn<SailOverview>(queryKeys.sail, (overview) => ({
        ...overview,
        engine: {
          ...withValues(overview.engine, limits),
          agentDefaults: withValues(overview.engine.agentDefaults, agentDefaults ?? {}),
        },
      })),
    ],
    order: () => "sail-engine",
  }));

/** Lets machines suggest improvements to an automation (Dream's opt-in), or stops them. */
export const useSetImprove = () =>
  useAtOnce<{ automation: string; improve: boolean }, void>(
    "Couldn't change whether machines suggest improvements",
    () => ({
      save: ({ automation, improve }) =>
        api(`/api/sail/improve/${enc(automation)}`, { method: "PUT", body: { improve } }),
      shows: ({ automation, improve }) => [
        shownIn<SailOverview>(queryKeys.sail, (overview) => ({
          ...overview,
          automations: overview.automations.map((a) => (a.key === automation ? { ...a, improve } : a)),
        })),
      ],
      order: ({ automation }) => `improve:${automation}`,
    }),
  );

/** Pause Sail, and back. Runs already going finish. */
export const useSetSailPaused = () =>
  useAtOnce<boolean, SailStatus>("Couldn't pause or resume Sail", () => ({
    save: (paused) => api(`/api/sail/${paused ? "pause" : "resume"}`, { body: {} }),
    shows: (paused) => [
      shownIn<SailOverview>(queryKeys.sail, (overview) => ({ ...overview, paused })),
      shownIn<BoardSnapshot>(queryKeys.board, (board) => ({ ...board, sail: { ...board.sail, paused } })),
    ],
    order: () => "sail-paused",
  }));

/** Lets Sail try a failed or skipped run again; sail.changed refreshes the runs. */
export const useRetrySailRun = () =>
  useApiMutation((id: string) => api<SailRun>(`/api/sail/runs/${enc(id)}/retry`, { method: "POST" }));

/** Dismisses a run's needs-attention flag without redoing its work, on `taskId`'s card too when it is known. */
export const useDismissSailRun = (taskId?: string) =>
  useAtOnce<string, SailRun>("Couldn't dismiss the run", (client) => ({
    save: (id) => api(`/api/sail/runs/${enc(id)}/dismiss`, { method: "POST" }),
    shows: (id) => [
      shownIn<SailOverview>(queryKeys.sail, (overview) => ({
        ...overview,
        needsYou: overview.needsYou.filter((need) => need.kind !== "failed_run" || need.run.id !== id),
      })),
      ...(taskId === undefined
        ? []
        : shownInTasks(
            new Map([
              [taskId, (task) => ({ ...task, attention: task.attention.filter((f) => f.key !== ATTENTION_SAIL_KEY) })],
            ]),
            knownTask(client),
          )),
    ],
    order: (id) => `sail-run:${id}`,
  }));

/**
 * Orchestrate's Run now in a project. The reply is the new state, written into the cache so the button shows the
 * request at once; sail.changed brings the run. A refusal (off, paused) is the toast.
 */
export function useRunOrchestrateNow(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api<OrchestrateState>(`/api/sail/orchestrate/${enc(projectId)}/run`, { method: "POST" }),
    onSuccess: (state) => queryClient.setQueryData(queryKeys.sailOrchestrate(projectId), state),
    onError: (error) => {
      toastManager.add({
        type: "warning",
        title: "Orchestrate didn't start",
        description: error instanceof Error ? error.message : String(error),
      });
    },
  });
}

/** Marks notifications read in the inbox: those that `which` picks of what is unread now, as more can arrive meanwhile. */
const shownRead = (client: QueryClient, which: (n: InboxNotification) => boolean): Shown[] => {
  const readAt = new Date().toISOString();
  const items = client.getQueryData<NotificationList>(queryKeys.notifications)?.items ?? [];
  const ids = new Set(items.filter((n) => n.readAt === null && which(n)).map((n) => n.id));
  return [shownIn<NotificationList>(queryKeys.notifications, (list) => withRead(list, ids, readAt))];
};

/** Marks one notification read. */
export const useMarkNotificationRead = () =>
  useAtOnce<string, InboxNotification>(null, (client) => ({
    save: (id) => api(`/api/notifications/${enc(id)}/read`, { method: "POST" }),
    shows: (id) => shownRead(client, (n) => n.id === id),
    order: (id) => `notification:${id}`,
  }));

/** Marks a task's unread notifications read, for when its panel opens. */
export const useMarkTaskNotificationsRead = () =>
  useAtOnce<string, NotificationList>(null, (client) => ({
    save: (taskId) => api("/api/notifications/read", { body: { taskId } }),
    shows: (taskId) => shownRead(client, (n) => n.taskId === taskId),
    order: (taskId) => `notifications:${taskId}`,
  }));

export const useMarkAllNotificationsRead = () =>
  useAtOnce<void, NotificationList>("Couldn't mark them read", (client) => ({
    save: () => api("/api/notifications/read-all", { method: "POST" }),
    shows: () => shownRead(client, () => true),
    order: () => "notifications",
  }));
