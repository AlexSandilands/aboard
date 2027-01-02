import type { WhereTarget, WhereWrite } from "@repo/contracts";
import type {
  DeleteTasksResult,
  AddLinkResult,
  AppSettings,
  AskSettingsInput,
  AskSettingsResult,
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
  LinkInput,
  MergePrInput,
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
  SetDeliveryInput,
  SetRunOnInput,
  SignOffRequest,
  StartPlanningSessionInput,
  StartPlanningSessionResult,
  StartPlanningThreadInput,
  StartPlanningThreadResult,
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
import { useCallback } from "react";
import { api, ApiError } from "~/lib/api";
import { snapshotCardRects } from "~/components/board/cardMotion";
import { epicOpenTasks } from "~/components/task/resolution.logic";
import { toastManager } from "~/components/ui/toast";
import { shownIn, changeItem, withValues, type Shown } from "./optimistic";
import { queryKeys, readPicksAgain } from "./queries";
import {
  dismissedFlags,
  restoredFlags,
  shownInTasks,
  shownProjectEdit,
  taskEdit,
  withAllRead,
  withRead,
} from "./shownChanges.logic";
import { scopeSettingPath, scopeWrite, whereWrite } from "./scopeWrites";
import { useAtOnce } from "./useAtOnce";
import { settingsWriteOptions } from "./settingsWrites";
import {
  knownTask,
  labelEditWrite,
  moveTaskWrite,
  prReviewersEditWrite,
  readPicksAfter,
  taskOrder,
} from "./taskWrites";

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

const titleOf = (opts: MutationOpts | undefined, title: string) => (opts?.silent ? null : (opts?.errorTitle ?? title));

/** What the Logbook calls the user, who dismisses a flag from here. */
const THE_USER = "user";

// ── Projects ─────────────────────────────────────────────────────────────

/**
 * Changes a project. Its own settings show at once; its repository, its folder, its target branch and archiving it once
 * they are done.
 */
export const useUpdateProject = (opts?: MutationOpts) =>
  useAtOnce<UpdateProjectInput & { id: string }, UpdatedProject>(
    titleOf(opts, "Couldn't save the project"),
    (client) => ({
      save: ({ id, ...input }) => api(`/api/projects/${enc(id)}`, { method: "PATCH", body: input }),
      shows: shownProjectEdit,
      order: ({ id }) => `project:${id}`,
      // Its folder isn't the checkout, or the repository lacks a branch its work goes into: nothing else says so until a
      // task has nowhere to run or start from.
      saved: ({ title, note }, { runOn }) => {
        // As in useSetRunOn, for each of its tasks that follows it.
        if (runOn !== undefined) readPicksAgain(client);
        if (note) toastManager.add({ type: "info", title: `${title} has another repository now`, description: note });
      },
    }),
  );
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
/** Signs off what PR reviewers asked the user to settle: the requests as shown, never one that came in since. */
export const useSignOff = (taskId: string, opts?: MutationOpts) =>
  useApiMutation(
    (requests: SignOffRequest[]) => api<TaskDetail>(`/api/tasks/${enc(taskId)}/sign-off`, { body: { requests } }),
    opts,
  );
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
  saved: (_task: TaskDetail, { projectId, manual }: UpdateTaskInput) => readPicksAfter(client, { projectId, manual }),
});

export const useUpdateTask = (opts?: MutationOpts) =>
  useAtOnce(titleOf(opts, "Couldn't save the task"), (client) => taskEditWrite(client, opts));

/**
 * Sets an epic's delivery. Switching to integration makes its branch on GitHub first, or checks that the one named is
 * there, so it can take a moment.
 */
export const useSetEpicDelivery = (epicId: string, opts?: MutationOpts) =>
  useApiMutation(
    (body: SetDeliveryInput) => api<TaskDetail>(`/api/tasks/${enc(epicId)}/delivery`, { method: "PUT", body }),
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
      readPicksAgain(client, taskId);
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

/** Adds a label to a task or takes one off. */
export const useEditLabels = (opts?: MutationOpts) =>
  useAtOnce(titleOf(opts, "Couldn't update the labels"), (client) => labelEditWrite(client));

/** Changes which reviewers a task's pull request gets. */
export const useEditPrReviewers = (opts?: MutationOpts) =>
  useAtOnce(titleOf(opts, "Couldn't save the reviewers"), (client) => prReviewersEditWrite(client));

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

/**
 * Moves a task (status and/or order). The move shows inside `mutate`, so a dropped card renders in its new slot in the
 * same commit that ends the drag and the drop animation lands there. A failed move slides the card back. PLAN_REQUIRED
 * errors are NOT toasted here: check `isPlanRequired(error)` on the promise and offer to write a plan. `silent` skips the
 * error toast for a caller that reports failures itself (the card menu's bulk move).
 */
export const useMoveTask = (opts?: MutationOpts) =>
  useAtOnce(
    (error) => (isPlanRequired(error) ? null : titleOf(opts, "Couldn't move task")),
    (client) => moveTaskWrite(client),
  );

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
/** Starts one planning session for several of a project's tasks on a machine; its links arrive over SSE. */
export const useStartPlanningThread = (projectId: string, opts?: MutationOpts) =>
  useApiMutation(
    (input: StartPlanningThreadInput) =>
      api<StartPlanningThreadResult>(`/api/projects/${enc(projectId)}/planning/t3-threads`, { body: input }),
    opts,
  );
export const useStartPlanningSession = (projectId: string, opts?: MutationOpts) =>
  useApiMutation(
    (input: StartPlanningSessionInput) =>
      api<StartPlanningSessionResult>(`/api/projects/${enc(projectId)}/planning/sessions`, { body: input }),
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

/** Saves settings, optimistically and in order (settingsWriteOptions). `errorTitle` heads the toast a failure shows; null shows none. */
export function useUpdateSettings(errorTitle: string | null = "Couldn't save settings") {
  const queryClient = useQueryClient();
  return useMutation(
    settingsWriteOptions(
      queryClient,
      (input) => api<AppSettings>("/api/settings", { method: "PATCH", body: input }),
      (error) => {
        if (errorTitle !== null) toastManager.add({ type: "error", title: errorTitle, description: error.message });
      },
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
  const set = useAtOnce("Couldn't save the Sail setting", (client) => scopeWrite(client, target));
  const { mutateAsync } = set;
  const mutate = useCallback(
    (vars: Parameters<typeof mutateAsync>[0]) => void mutateAsync(vars).catch(() => onRejected?.()),
    [mutateAsync, onRejected],
  );
  return { ...set, mutate };
}

/**
 * Saves the scope writes an edit in the Where it runs widget comes to (see `sailWhere.ts` in contracts), one PUT
 * each, in order. They are worked out as it is sent, from what the server has. A scope's mode and config go in one PUT, and config keys merge over the scope's latest saved config
 * (the server replaces it whole), as `useSetSailScope` does. If one is refused the ones before it stay: what the server
 * kept is read again.
 */
export const useApplyWhere = (automation: string) =>
  useAtOnce("Couldn't save where it runs", (client) => whereWrite(client, automation));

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
            await api<SailScopeEntry[]>(scopeSettingPath(target, automation), {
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

/** Dismisses a run's needs-attention flag without redoing its work. */
export const useDismissSailRun = () =>
  useAtOnce<string, SailRun>("Couldn't dismiss the run", () => ({
    save: (id) => api(`/api/sail/runs/${enc(id)}/dismiss`, { method: "POST" }),
    shows: (id) => [
      shownIn<SailOverview>(queryKeys.sail, (overview) => ({
        ...overview,
        needsYou: overview.needsYou.filter((need) => need.kind !== "failed_run" || need.run.id !== id),
      })),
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

/** Marks the whole inbox read, which can hold more than the list here does. */
export const useMarkAllNotificationsRead = () =>
  useAtOnce<void, NotificationList>("Couldn't mark them read", (client) => ({
    save: () => api("/api/notifications/read-all", { method: "POST" }),
    shows: () => {
      const atClick = client.getQueryData<NotificationList>(queryKeys.notifications);
      if (!atClick) return [];
      const readAt = new Date().toISOString();
      return [shownIn<NotificationList>(queryKeys.notifications, (list) => withAllRead(list, atClick, readAt))];
    },
    order: () => "notifications",
  }));
