import {
  MOVED_TASKS_PATH,
  isBoardOperation,
  type MovedAwayNow,
  SESSION_PATH,
  type SessionInfo,
  type AgentHarness,
  type AgentModels,
  type AppSettings,
  type OperationId,
  type OperationSettings,
  type SailModeRow,
  type SailOverview,
  type SailActiveRun,
  type SailRun,
  type SailScopeEntry,
  type SailStatus,
  type OrchestrateState,
  type BoardEvent,
  type BoardSnapshot,
  type DescriptionHit,
  type FsBrowseResult,
  type ProjectBranches,
  type ProjectIconCandidates,
  type IntegrationsStatus,
  type PrFixInfo,
  type MergeWarning,
  type CommandRun,
  type ManageAsk,
  type NotificationList,
  type NotStarting,
  type SkillInfo,
  type SocialFeed,
  type StatsPeriod,
  type StatsResponse,
  type MachinePick,
  type PlannedPicks,
  type SessionLaunchOptions,
  type MoveCheck,
  type T3LaunchOptions,
  type T3ModelCatalog,
  type TaskDetail,
  type TaskSummary,
  type TrashedTask,
  type Project,
} from "@repo/contracts";
import {
  queryOptions,
  keepPreviousData,
  useQueries,
  useQuery,
  useQueryClient,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import { useCallback, useEffect, useMemo } from "react";
import { taskActiveRun, taskActiveRuns } from "~/components/sail/sail.logic";
import { projectHasOrchestrateWork } from "~/components/sail/orchestrate.logic";
import { followupCodeBranch } from "~/components/handoff/handoff.logic";
import { deliverNotification } from "~/components/notifications/delivery";
import { withCreated } from "~/components/notifications/notifications.logic";
import {
  overridingProjects,
  pageProject,
  type ProjectOverrideField,
  scopeProjects,
} from "~/components/settings/shell/settingsScope.logic";
import { ApiError, api, boardReady, eventsUrl } from "~/lib/api";
import { boardKnown } from "~/lib/boardAddress";
import { earlyBoardRevision, takeEarlyBoard } from "~/lib/earlyBoard";
import { clockOf, type BoardClock } from "~/lib/boardClock.logic";
import { snapshotCardRects } from "~/components/board/cardMotion";
import { applyBoardEvent, eventMovesCards, shareBoardData } from "./boardReducer";
import {
  EVENT_REFETCHES,
  RECONNECT_REFETCHES,
  SHOWN_WHILE_HIDDEN,
  coveringKeys,
  followBoardReads,
  followDeviceReads,
  gatheredReads,
  refetchAfterStreamClosed,
  whenBoardRead,
  refetchesOf,
  refetchesWhileHidden,
} from "./liveSync.logic";
import { catchUpWith, followedWhileHidden, isFollowedWhileHidden, onPageVisibility, pageHidden } from "./hiddenPage";
import { type Gap, MissedEvents } from "./missedEvents.logic";
import { isOffline, useConnection } from "./connection";
import {
  connectTimeout,
  type ManageState,
  OFFLINE_GRACE_MS,
  QUIET_MS,
  SILENCE_MS,
  STEADY_MS,
  manageState,
  reconnectDelay,
  reopenDelay,
} from "./connection.logic";
import { withPendingSettingsWrites } from "./settingsWrites";
import { patchServerCopy, serverCopyOf } from "./optimistic";
import { queryKeys, type SailRunsScope } from "./queryKeys";

export { queryKeys };

export type { SailRunsScope };

/** Pause, engine limits and the automation catalogue. Re-read when a settings page or popover opens. */
export function useSailOverview(enabled = true) {
  return useQuery({
    queryKey: queryKeys.sail,
    queryFn: ({ signal }) => api<SailOverview>("/api/sail", { signal }),
    enabled,
    staleTime: 30_000,
  });
}

/** Every automation as seen from the board (`projectId` null) or one project: its own switch and what it resolves to. */
export function useSailScope(projectId: string | null, enabled = true) {
  return useQuery({
    queryKey: queryKeys.sailScope(projectId),
    queryFn: ({ signal }) =>
      api<SailScopeEntry[]>(projectId ? `/api/sail/projects/${encodeURIComponent(projectId)}` : "/api/sail/board", {
        signal,
      }),
    enabled,
    staleTime: 30_000,
  });
}

/**
 * Every listed project's automations at once, for where each automation is on in Settings → Automations. Shares its
 * cache with `useSailScope`.
 */
export function useSailProjectScopes(projectIds: readonly string[]) {
  return useQueries({
    queries: projectIds.map((projectId) => ({
      queryKey: queryKeys.sailScope(projectId),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api<SailScopeEntry[]>(`/api/sail/projects/${encodeURIComponent(projectId)}`, { signal }),
      staleTime: 30_000,
    })),
  });
}

/** Every switch that is set at any scope (board, projects, epics), for the Where it runs widget. One read, not one per scope. */
export function useSailModes(enabled = true) {
  return useQuery({
    queryKey: queryKeys.sailModes,
    queryFn: ({ signal }) => api<SailModeRow[]>("/api/sail/modes", { signal }),
    enabled,
    staleTime: 30_000,
  });
}

/** Every automation as seen from an epic: its own switch and what it resolves to through its project and the board. */
export function useSailEpicScope(projectId: string, epicId: string, enabled = true) {
  return useQuery({
    queryKey: queryKeys.sailEpicScope(projectId, epicId),
    queryFn: ({ signal }) =>
      api<SailScopeEntry[]>(`/api/sail/projects/${encodeURIComponent(projectId)}/epics/${encodeURIComponent(epicId)}`, {
        signal,
      }),
    enabled,
    staleTime: 30_000,
  });
}

/** The most runs of one task the board asks for, which is the most the server gives. A task with more shows the latest. */
export const TASK_RUNS_LIMIT = 200;

/** A task's or project's runs, newest first. Invalidated by every sail.changed. */
export function useSailRuns(scope: SailRunsScope | null) {
  return useQuery({
    queryKey: queryKeys.sailRuns(scope ?? { taskId: "" }),
    queryFn: ({ signal }) => {
      const query = new URLSearchParams(scope ?? {});
      if (scope && "taskId" in scope) query.set("limit", String(TASK_RUNS_LIMIT));
      return api<SailRun[]>(`/api/sail/runs?${query}`, { signal });
    },
    enabled: !!scope,
  });
}

/**
 * Orchestrate in one project, for its section of the lane popover. Refetched on sail.changed and on task changes
 * (they decide whether it is idle) while open, and once a minute for what moves with the clock.
 */
export function useOrchestrateState(projectId: string, enabled = true) {
  return useQuery({
    queryKey: queryKeys.sailOrchestrate(projectId),
    queryFn: ({ signal }) =>
      api<OrchestrateState>(`/api/sail/orchestrate/${encodeURIComponent(projectId)}`, { signal }),
    enabled,
    refetchInterval: 60_000,
  });
}

/** Skills on disk a reviewer can follow: the user's, plus the project's when given. Re-read when a picker opens. */
export function useSkills(projectId: string | null, enabled = true) {
  return useQuery({
    queryKey: queryKeys.skills(projectId),
    queryFn: ({ signal }) =>
      api<SkillInfo[]>(`/api/skills${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ""}`, { signal }),
    enabled,
    staleTime: 0,
  });
}

/**
 * Whether the server let this browser in for being on its own computer (`local` sign-in, ADR 0041): there is then no
 * sign-in to leave. Undefined until it has answered, or when it couldn't be read.
 */
export function useLetInLocally(): boolean | undefined {
  // Unknown while it hasn't answered, and when reading it failed: a failure is not "signed in elsewhere".
  return useSessionInfo().data?.local;
}

/** What the server says of this browser's credential and how its owner signs in. */
export function useSessionInfo() {
  return useQuery({
    queryKey: queryKeys.session,
    queryFn: ({ signal }) => api<SessionInfo>(SESSION_PATH, { signal }),
    staleTime: Infinity,
    // What says that the read failed reads this too: were mounting it a new try, the two would go round for ever.
    retryOnMount: false,
  });
}

/** Whether this device can manage Cortex (ADR 0051): change the Server pages, Sail's automations and Agent controls. */
export const useManageState = (): ManageState => manageState(useSessionInfo());

/** The same as a yes or a no; undefined while the server hasn't said, also when it couldn't be asked. */
export function useCanManage(): boolean | undefined {
  const state = useManageState();
  return state === "yes" ? true : state === "no" ? false : undefined;
}

const NO_ASKS: ManageAsk[] = [];

/** The devices that ask to manage Cortex: only for one that can answer, and none for the others. */
export const useManageAsks = (): readonly ManageAsk[] => useSessionInfo().data?.asks ?? NO_ASKS;

const NO_COMMAND_ASKS: CommandRun[] = [];

/** The commands that wait for the owner's yes, the oldest first: only for a device that can answer (ADR 0061). */
export const useCommandAsks = (): readonly CommandRun[] => useSessionInfo().data?.commandAsks ?? NO_COMMAND_ASKS;

/** Whether what only such a device changes is switched off: until the server has said that this one can. */
export const useCantManage = (): boolean => useManageState() !== "yes";

/**
 * The whole board: projects, task summaries and T3 status. Kept live by useBoardEvents. It re-renders on every change to
 * any task, so what is on every card or lane, or always mounted, reads its part with one of the hooks below instead.
 */
export function useBoard() {
  return useQuery(boardQuery);
}

const boardQuery = {
  queryKey: queryKeys.board,
  queryFn: async ({ signal }: { signal: AbortSignal }) =>
    (await takeEarlyBoard()) ?? api<BoardSnapshot>("/api/board", { signal }),
  structuralSharing: shareBoardData,
};

/** A part of the board; re-renders only when what `select` returns changes. Undefined until the board is in. */
export function useBoardSelect<T>(select: (board: BoardSnapshot) => T): T | undefined {
  return useQuery({ ...boardQuery, select }).data;
}

/** One of the board's projects; re-renders only when it changes. */
export function useBoardProject(id: string | null | undefined): Project | undefined {
  return useBoardSelect((board) => board.projects.find((p) => p.id === id));
}

/** The board's projects in lane order; re-renders only when one of them changes. */
export function useBoardProjects(): Project[] | undefined {
  return useBoardSelect((board) => board.projects);
}

/** One task, as far as the board shows it; re-renders only when it changes. */
export function useBoardTask(id: string | null | undefined): TaskSummary | undefined {
  return useBoardSelect((board) => board.tasks.find((t) => t.id === id));
}

/** What the board knows of T3 Code; re-renders only when that changes. */
export function useT3Status(): BoardSnapshot["integrations"]["t3"] | undefined {
  return useBoardSelect((board) => board.integrations.t3);
}

/** The label colours the user picked; re-renders only when they change. */
export function useBoardLabelColors(): BoardSnapshot["labelColors"] | undefined {
  return useBoardSelect((board) => board.labelColors);
}

/** Whether any of the board's projects has a repository, so a machine could have a folder for it. */
export function useHasRepositories(): boolean {
  return useQuery({ ...boardQuery, select: hasRepositories }).data ?? false;
}
const hasRepositories = (board: BoardSnapshot) => board.projects.some((p) => p.repository !== null);

/** The board's project ids in lane order; re-renders only when they change. */
export function useProjectIds(): ReadonlyArray<string> | undefined {
  return useQuery({ ...boardQuery, select: (board) => board.projects.map((p) => p.id) }).data;
}

/** The project the Projects page shows for a `?project=`, and whether it is General; re-renders only when they change. */
export function usePageProject(requested: string | undefined): { project: Project; general: boolean } | null {
  const select = useCallback(
    (board: BoardSnapshot) => {
      const project = pageProject(scopeProjects(board.projects), requested);
      return project && { project, general: project.id === board.generalProjectId };
    },
    [requested],
  );
  return useQuery({ ...boardQuery, select }).data ?? null;
}

const NO_PROJECTS: never[] = [];

/** The live projects that set their own value for a field over the board's; re-renders only when they change. */
export function useOverridingProjects(field: ProjectOverrideField): ReadonlyArray<BoardSnapshot["projects"][number]> {
  const select = useCallback((board: BoardSnapshot) => overridingProjects(board.projects, field), [field]);
  return useQuery({ ...boardQuery, select }).data ?? NO_PROJECTS;
}

/** Pause and the runs in flight, from the board snapshot; re-renders only when they change. */
export function useSailStatus(): SailStatus | undefined {
  return useQuery({ ...boardQuery, select: (board) => board.sail }).data;
}

/** Whether the project has a task Orchestrate would look at, for the lane pill's timer. */
export function useProjectHasOrchestrateWork(projectId: string): boolean {
  return (
    useQuery({ ...boardQuery, select: (board) => projectHasOrchestrateWork(board.tasks, projectId) }).data ?? false
  );
}

/**
 * The branch a Done task's code is on while it isn't on the default one (see followupCodeBranch), for its card chip and its
 * follow-up hand-off; re-renders only when it changes.
 */
export function useFollowupCodeBranch(
  task: Parameters<typeof followupCodeBranch>[0] & Pick<TaskSummary, "projectId">,
): string | null {
  return (
    useQuery({
      ...boardQuery,
      select: (board) =>
        followupCodeBranch(task, board.tasks, board.projects.find((p) => p.id === task.projectId)?.repository),
    }).data ?? null
  );
}

/** A run in flight on a task. The reducer keeps run objects stable between events. */
export function useTaskActiveRun(taskId: string): SailActiveRun | undefined {
  return useQuery({ ...boardQuery, select: (board) => taskActiveRun(board.sail, taskId) }).data;
}

const NO_RUNS: SailActiveRun[] = [];

/** Every run in flight on a task, for its card badge; re-renders only when they change. */
export function useTaskActiveRuns(taskId: string): SailActiveRun[] {
  return useQuery({ ...boardQuery, select: (board) => taskActiveRuns(board.sail, taskId) }).data ?? NO_RUNS;
}

/** Whether a run is in flight on a task; re-renders only when that changes. */
export const useTaskHasRun = (taskId: string): boolean =>
  useBoardSelect((board) => taskActiveRuns(board.sail, taskId).length > 0) ?? false;

const NO_TASKS: TaskSummary[] = [];

/** These tasks, as far as the board shows them; re-renders only when one of them changes. */
export function useTasksById(ids: readonly string[]): TaskSummary[] {
  return (
    useQuery({ ...boardQuery, select: (board) => board.tasks.filter((task) => ids.includes(task.id)) }).data ?? NO_TASKS
  );
}

/**
 * Archived tasks, which the board snapshot leaves out. Only fetched while "Show archived" is on;
 * invalidated by every task.upserted (a task may have just been archived or unarchived).
 */
export function useArchivedTasks(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.archivedTasks,
    queryFn: async ({ signal }) =>
      (await api<TaskSummary[]>("/api/tasks?includeArchived=true", { signal })).filter((t) => t.archivedAt),
    enabled,
  });
}

/**
 * What a search finds by description, which the board's page doesn't have. `text` is the search with its typing paused.
 * An answer that never comes only leaves these out, so nothing is said about it.
 */
export function useDescriptionHits(text: string, archived: boolean) {
  return useQuery({
    queryKey: queryKeys.descriptionSearch(text, archived),
    queryFn: async ({ signal }) => {
      const query = new URLSearchParams({ q: text, ...(archived ? { includeArchived: "true" } : {}) });
      const hits = await api<DescriptionHit[]>(`/api/tasks/search?${query}`, { signal });
      return new Map(hits.map((hit) => [hit.id, hit.excerpt]));
    },
    enabled: text !== "",
    staleTime: 30_000,
    gcTime: 60_000,
    retry: false,
  });
}

/**
 * The tasks that moved away from this board with their projects, and where each is now, so their old numbers still
 * find them. A move resets the board, which refetches it.
 */
export function useMovedTasks(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.movedTasks,
    queryFn: ({ signal }) => api<MovedAwayNow[]>(MOVED_TASKS_PATH, { signal }),
    enabled,
    staleTime: 60_000,
  });
}

/** The trash, for Settings → Tasks → Recently deleted. Invalidated by every task.deleted and task.upserted (a restore). */
export function useTrash() {
  return useQuery({
    queryKey: queryKeys.trash,
    queryFn: ({ signal }) => api<TrashedTask[]>("/api/tasks/trash", { signal }),
  });
}

/** The query for a task's full detail; the panel, the card's prefetch and the card menus share its cache entry. */
function taskDetailQuery(taskId: string) {
  return {
    queryKey: queryKeys.task(taskId),
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      api<TaskDetail>(`/api/tasks/${encodeURIComponent(taskId)}`, { signal }),
  };
}

/** Full task detail (plan, events). Invalidated by task.detail_changed for that task. */
export function useTaskDetail(taskId: string | null | undefined) {
  return useQuery({
    ...taskDetailQuery(taskId ?? ""),
    enabled: !!taskId,
  });
}

/**
 * Starts loading a task's detail as the pointer goes down on its card, so it has usually arrived by the click. The
 * panel then renders its contents in the same commit that mounts it, before its slide starts, instead of as a second
 * render in the middle of the slide.
 */
export function usePrefetchTaskDetail() {
  const queryClient = useQueryClient();
  return useCallback(
    (taskId: string) => void queryClient.prefetchQuery({ ...taskDetailQuery(taskId), staleTime: 5_000 }),
    [queryClient],
  );
}

const settingsQuery = (queryClient: QueryClient) => ({
  queryKey: queryKeys.settings,
  queryFn: async ({ signal }: { signal: AbortSignal }) =>
    withPendingSettingsWrites(queryClient, await api<AppSettings>("/api/settings", { signal })),
});

export function useSettings() {
  const queryClient = useQueryClient();
  return useQuery(settingsQuery(queryClient));
}

/**
 * Part of the settings. The query's structural sharing keeps the result the same object while the parts it reads are
 * unchanged, so a component that reads a few settings doesn't re-render on every other one. `select` must be stable
 * (defined outside the component, or memoised).
 */
export function useSettingsSelect<T>(select: (settings: AppSettings) => T): T | undefined {
  const queryClient = useQueryClient();
  return useQuery({ ...settingsQuery(queryClient), select }).data;
}

/**
 * The settings that say what an operation runs on: `op`'s own board choice, the tiers, custom models and providers
 * (none for a picker that isn't an operation's), so a model picker or an operation's row skips other settings.
 */
export function useOperationSettings(op: OperationId | null): OperationSettings | undefined {
  const select = useCallback(
    (settings: AppSettings): OperationSettings => ({
      providers: settings.providers,
      modelTiers: settings.modelTiers,
      modelProfiles: settings.modelProfiles,
      operationModels:
        op && isBoardOperation(op) && settings.operationModels[op] ? { [op]: settings.operationModels[op] } : {},
    }),
    [op],
  );
  return useSettingsSelect(select);
}

const selectUnlisted = (settings: AppSettings) => settings.unlistedProjects;
const NONE_UNLISTED: ReadonlyArray<string> = [];

/**
 * The projects the sidebar leaves out, by id. `saved` is null until the settings are read, and only it may be edited:
 * the whole list is written. `shown` is what to draw: null at first, so the sidebar doesn't list them all for a moment,
 * and none when the settings couldn't be read (`failed`, which stays so while they are read again).
 */
export function useUnlistedProjects() {
  const queryClient = useQueryClient();
  const { data, isFetched, isFetching, refetch } = useQuery({ ...settingsQuery(queryClient), select: selectUnlisted });
  const saved: ReadonlyArray<string> | null = data ?? null;
  const failed = saved === null && isFetched;
  return { saved, shown: saved ?? (failed ? NONE_UNLISTED : null), failed, isFetching, refetch };
}

const selectTimeZone = (settings: AppSettings) => settings.timeZone;

/** The clock the board's schedules go by, and whether its zone has to be named (docs/features/cortex.md#time-zone). */
export function useBoardClock(): BoardClock {
  const zone = useSettingsSelect(selectTimeZone);
  return useMemo(() => clockOf(zone), [zone]);
}

/** The attention inbox, newest first, with the unread count. Kept live by useBoardEvents. */
export function useNotifications() {
  return useQuery({
    queryKey: queryKeys.notifications,
    queryFn: ({ signal }) => api<NotificationList>("/api/notifications", { signal }),
  });
}

export function useIntegrationsStatus(enabled = true) {
  return useQuery({
    queryKey: queryKeys.integrations,
    queryFn: ({ signal }) => api<IntegrationsStatus>("/api/integrations/status", { signal }),
    enabled,
    staleTime: 30_000,
  });
}

/**
 * The models each CLI lists on the connected machines, for the pickers on the Models page, with the machines that list a
 * model only some do. Cortex asks the machines (a few seconds the first time) and keeps their answers for ten minutes, so
 * this runs only where it is `enabled`.
 */
const agentModelsQuery = {
  queryKey: queryKeys.agentModels,
  queryFn: ({ signal }: { signal: AbortSignal }) => api<AgentModels>("/api/agent-models", { signal }),
  // A scan that failed comes back as a reply with an error; the server doesn't keep it, so neither does this.
  staleTime: (query: { state: { data?: AgentModels } }) =>
    query.state.data?.harnesses.some((h) => h.error) ? 0 : 10 * 60_000,
};

export function useAgentModels(enabled: boolean) {
  return useQuery({ ...agentModelsQuery, enabled });
}

/**
 * What "Fix in →" starts a session with: the PR's branch and Fix PRs' prompt for its problems now. Read each time.
 * `harness` is the CLI it starts in, since one that picks its own session id is told to link itself.
 */
export function usePrFix(linkId: string | null, harness: AgentHarness | null = null) {
  return useQuery({
    queryKey: queryKeys.prFix(linkId ?? "", harness),
    queryFn: ({ signal }) =>
      api<PrFixInfo>(
        `/api/links/${encodeURIComponent(linkId!)}/fix${harness ? `?harness=${encodeURIComponent(harness)}` : ""}`,
        { signal },
      ),
    enabled: !!linkId,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
}

/**
 * What is at work on a PR link's task (a hand-over, a Sail run, an agent), which the merge dialog warns about before the
 * Merge button merges anyway. Read each time the dialog opens.
 */
export function useMergeWarning(linkId: string) {
  return useQuery({
    queryKey: queryKeys.mergeWarning(linkId),
    queryFn: ({ signal }) => api<MergeWarning>(`/api/links/${encodeURIComponent(linkId)}/merge`, { signal }),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
}

/**
 * Images in the project's folder on a machine, with their bytes, for the icon picker's Image tab; only asked for while
 * that tab is showing and a machine is chosen.
 */
export function useIconCandidates(projectId: string | null, machineId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.iconCandidates(projectId ?? "", machineId ?? ""),
    queryFn: ({ signal }) =>
      api<ProjectIconCandidates>(
        `/api/projects/${encodeURIComponent(projectId ?? "")}/icon-candidates?machine=${encodeURIComponent(machineId ?? "")}`,
        { signal },
      ),
    enabled: enabled && !!projectId && !!machineId,
    // The folder changes under the board, so a reopened picker looks again.
    staleTime: 0,
    retry: false,
  });
}

/** The branches of a project's repository with `search` in their name, asked of its git host while a picker is open. */
export function useProjectBranches(projectId: string, search: string, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.projectBranches(projectId, search),
    queryFn: ({ signal }) =>
      api<ProjectBranches>(
        `/api/projects/${encodeURIComponent(projectId)}/branches${search ? `?query=${encodeURIComponent(search)}` : ""}`,
        { signal },
      ),
    enabled,
    // Branches are pushed and deleted under the board, so a reopened picker looks again.
    staleTime: 0,
    retry: false,
    // The rows found so far stay, filtered by what is typed, until the next answer.
    placeholderData: keepPreviousData,
  });
}

/**
 * How long the launch options of a closed dialog (or a prefetch nobody opened) stay in the cache. Reopening inside it
 * shows them at once while a refresh runs; choices the user has made in the dialog are never moved by it.
 */
const LAUNCH_OPTIONS_GC_MS = 30_000;
/** Opening the hand-off menu again within this long doesn't prefetch the launch options again. */
const LAUNCH_OPTIONS_PREFETCH_STALE_MS = 15_000;

/**
 * `?handoff=<id>` for the launch options of a custom hand-off's dialog, which start on its model, and `on=<machine>`
 * for a session that writes code moving a started task to another machine: that machine's options.
 */
const handoffQuery = (handoffId: string | null | undefined, on?: string | null) => {
  const params = new URLSearchParams();
  if (handoffId) params.set("handoff", handoffId);
  if (on) params.set("on", on);
  const query = params.toString();
  return query ? `?${query}` : "";
};

/** Under the task's key, so whatever drops the task's options drops a hand-off's and a move's too. */
const launchOptionsKey = (base: readonly unknown[], handoffId?: string | null, on?: string | null) => [
  ...base,
  ...(handoffId ? [handoffId] : []),
  ...(on ? [{ on }] : []),
];

const t3LaunchOptionsQuery = (taskId: string, handoffId?: string | null, on?: string | null) => ({
  queryKey: launchOptionsKey(queryKeys.t3LaunchOptions(taskId), handoffId, on),
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    api<T3LaunchOptions>(`/api/tasks/${encodeURIComponent(taskId)}/t3-launch-options${handoffQuery(handoffId, on)}`, {
      signal,
    }),
  gcTime: LAUNCH_OPTIONS_GC_MS,
  retry: false,
});

/**
 * Models, refs and defaults for starting a T3 Code thread. Cached briefly (see prefetchT3LaunchOptions) but always
 * refreshed when the dialog opens, since T3 can change between two opens.
 */
export function useT3LaunchOptions(taskId: string | null, handoffId?: string | null, on?: string | null) {
  return useQuery({
    ...t3LaunchOptionsQuery(taskId ?? "", handoffId, on),
    enabled: !!taskId,
    staleTime: 0,
  });
}

const sessionLaunchOptionsQuery = (taskId: string, handoffId?: string | null, on?: string | null) => ({
  queryKey: launchOptionsKey(queryKeys.sessionLaunchOptions(taskId), handoffId, on),
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    api<SessionLaunchOptions>(
      `/api/tasks/${encodeURIComponent(taskId)}/session-launch-options${handoffQuery(handoffId, on)}`,
      { signal },
    ),
  gcTime: LAUNCH_OPTIONS_GC_MS,
  retry: false,
});

/**
 * Where a task on Any machine would go if it started now, or why no machine can take it
 * (fleet.md#any-machine). Machines' readings come with their heartbeat, not as events, so it is read again each minute
 * while shown. `runOn` is the choice it follows (`placementOf`), null while the board picks nothing for it. Each choice
 * has a pick of its own, so one made for another list is never shown for this one.
 */
export const useMachinePickPreview = (taskId: string, runOn: string | null) =>
  useQuery(machinePickQuery(taskId, runOn));

export const machinePickQuery = (taskId: string, runOn: string | null) =>
  queryOptions({
    queryKey: queryKeys.machinePick(taskId, runOn ?? ""),
    queryFn: ({ signal }) =>
      api<{ pick: MachinePick | null }>(`/api/tasks/${encodeURIComponent(taskId)}/machine-pick`, { signal }).then(
        (r) => r.pick,
      ),
    enabled: runOn !== null,
    staleTime: 15_000,
    refetchInterval: runOn !== null ? 60_000 : false,
    retry: false,
  });

export const plannedPicksQuery = queryOptions({
  queryKey: queryKeys.plannedPicks,
  queryFn: ({ signal }) => api<PlannedPicks>("/api/machine-picks", { signal }).then((r) => r.picks),
  staleTime: 15_000,
  refetchInterval: 60_000,
  retry: false,
});

/** A task's own among the picks; null when it isn't there, or was made by another choice than the task shows now. */
export const pickBy = (picks: PlannedPicks["picks"], taskId: string, runOn: string | null): MachinePick | null => {
  const planned = picks[taskId];
  return planned && planned.by === runOn ? planned.pick : null;
};

/**
 * `useMachinePickPreview` for a Planned task on a card: read once for every card on the board, however many there are,
 * and as often. A task that just came to Planned, or was given another choice in some window, isn't in what was read:
 * the picks are read again then, once for each such change.
 */
export function usePlannedPick(taskId: string, runOn: string | null): MachinePick | undefined {
  const queryClient = useQueryClient();
  const { data } = useQuery({
    ...plannedPicksQuery,
    enabled: runOn !== null,
    select: (picks) => pickBy(picks, taskId, runOn),
  });
  const missing = runOn !== null && data === null;
  useEffect(() => {
    if (missing) gatheredReads(queryClient)([queryKeys.plannedPicks]);
  }, [missing, runOn, queryClient]);
  return runOn === null ? undefined : (data ?? undefined);
}

/**
 * After a choice of where tasks run was saved, a task's or (without one) a project's. Shown at once, the new choice may
 * have asked for its pick before the server had it. The cards keep the picks of the other tasks meanwhile.
 */
export function readPicksAgain(queryClient: QueryClient, taskId?: string): void {
  const own = JSON.stringify(queryKeys.plannedPicks);
  void queryClient.resetQueries({
    queryKey: taskId ? queryKeys.machinePick(taskId) : queryKeys.machinePickAll,
    predicate: (query) => query.queryHash !== own,
  });
  void queryClient.invalidateQueries({ queryKey: queryKeys.plannedPicks });
}

/**
 * Why Sail isn't starting a planned task flagged for it, or null (sail.md#why-a-task-isnt-starting). Asked apart from
 * the task's detail, which has no word from the machines. A machine's room and an agent that has been quiet long
 * enough come with no event, so it is read again each half minute while shown.
 */
export function useNotStarting(taskId: string, asked: boolean): NotStarting | null {
  const { data } = useQuery({
    queryKey: queryKeys.notStarting(taskId),
    queryFn: ({ signal }) =>
      api<{ notStarting: NotStarting | null }>(`/api/tasks/${encodeURIComponent(taskId)}/not-starting`, {
        signal,
      }).then((r) => r.notStarting),
    enabled: asked,
    refetchInterval: 30_000,
    retry: false,
  });
  // What was read before the task stopped asking is still cached.
  return asked ? (data ?? null) : null;
}

/**
 * CLIs, branches and the tier's models for the new-session dialog. Cached briefly like T3's (see
 * usePrefetchSessionLaunchOptions) but always refreshed when the dialog opens.
 */
export function useSessionLaunchOptions(taskId: string | null, handoffId?: string | null, on?: string | null) {
  return useQuery({ ...sessionLaunchOptionsQuery(taskId ?? "", handoffId, on), enabled: !!taskId, staleTime: 0 });
}

/** What a planning session for several of the project's tasks can start with on a machine: its T3 Code, or its CLIs. */
const planningOptionsQuery = <T>(projectId: string, kind: "t3" | "session", machineId: string | null) => ({
  queryKey: queryKeys.planningOptions(projectId, kind, machineId),
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    api<T>(
      `/api/projects/${encodeURIComponent(projectId)}/planning/${kind}-options?${new URLSearchParams({ machineId: machineId ?? "" }).toString()}`,
      { signal },
    ),
  gcTime: LAUNCH_OPTIONS_GC_MS,
  staleTime: 0,
  retry: false,
  enabled: machineId !== null,
});

export const usePlanningT3Options = (projectId: string, machineId: string | null) =>
  useQuery(planningOptionsQuery<T3LaunchOptions>(projectId, "t3", machineId));

export const usePlanningSessionOptions = (projectId: string, machineId: string | null) =>
  useQuery(planningOptionsQuery<SessionLaunchOptions>(projectId, "session", machineId));

/**
 * Whether a started task can move to `to` (a machine's id, or `here`) for a session that writes code, read as
 * the window's strip pick changes. Keyed on where the task is, so a pull-back or take-back asks again.
 */
export function useMoveCheck(
  task: { id: string; hold?: { machineId: string } | null } | null,
  to: string | null,
  kind: "t3" | "session",
) {
  return useQuery({
    queryKey: ["moveCheck", task?.id ?? "", task?.hold?.machineId ?? "here", to ?? "", kind] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      api<MoveCheck>(
        `/api/tasks/${encodeURIComponent(task!.id)}/move?${new URLSearchParams({ to: to!, kind }).toString()}`,
        { signal },
      ),
    enabled: !!task && !!to,
    staleTime: 0,
    retry: false,
  });
}

/**
 * Starts loading the launch options of a dialog the user is about to open (the hand-off menu just opened), so they
 * are there, or nearly, when it does.
 */
export function usePrefetchT3LaunchOptions() {
  const queryClient = useQueryClient();
  return (taskId: string) => {
    void queryClient.prefetchQuery({ ...t3LaunchOptionsQuery(taskId), staleTime: LAUNCH_OPTIONS_PREFETCH_STALE_MS });
  };
}

/**
 * The same for the Claude Code / Copilot session dialog: its options, and the CLIs' model list its picker offers (a
 * first scan starts the CLIs, which takes seconds).
 */
export function usePrefetchSessionLaunchOptions() {
  const queryClient = useQueryClient();
  return (taskId: string) => {
    void queryClient.prefetchQuery({
      ...sessionLaunchOptionsQuery(taskId),
      staleTime: LAUNCH_OPTIONS_PREFETCH_STALE_MS,
    });
    void queryClient.prefetchQuery(agentModelsQuery);
  };
}

/** How fresh the options the task panel keeps loaded must be for its observer not to load them again (keepQueriesWarm). */
const LAUNCH_OPTIONS_WARM_STALE_MS = 60_000;

/**
 * The queries the task panel keeps loaded while it stays on a task (useKeepLaunchOptionsWarm): the options of each
 * dialog the hand-off menu offers, and the CLIs' model list for a session's. Not reloaded on focus; the dialog
 * refreshes them when it opens anyway.
 */
export function launchOptionsToKeepWarm(taskId: string, offered: { t3: boolean; session: boolean }) {
  const warm = { staleTime: LAUNCH_OPTIONS_WARM_STALE_MS, refetchOnWindowFocus: false, refetchOnReconnect: false };
  return [
    ...(offered.t3 ? [{ ...t3LaunchOptionsQuery(taskId), ...warm }] : []),
    ...(offered.session
      ? [
          { ...sessionLaunchOptionsQuery(taskId), ...warm },
          // A scan with a CLI missing counts as stale at once (agentModelsQuery), which would ask again for every task
          // the panel stays on; the panel holds it for a minute like the options, and the dialog still asks on open.
          { ...agentModelsQuery, ...warm },
        ]
      : []),
  ];
}

/** T3 Code's providers and models, for choosing each model tier's T3 model in settings. */
export function useT3ModelCatalog(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.t3Models,
    queryFn: ({ signal }) => api<T3ModelCatalog>("/api/integrations/t3/models", { signal }),
    enabled,
    staleTime: 0,
    retry: false,
  });
}

/** A machine's sub-folders of `path` for the folder pickers. Empty path = the home folder of the machine's user. */
export function useMachineFsBrowse(machineId: string | null, path: string, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.fsBrowse(machineId ?? "", path),
    queryFn: ({ signal }) =>
      api<FsBrowseResult>(
        `/api/fleet/${encodeURIComponent(machineId ?? "")}/fs/browse?path=${encodeURIComponent(path)}`,
        {
          signal,
        },
      ),
    enabled: enabled && machineId !== null,
    staleTime: 10_000,
    retry: false,
  });
}

/** How long a click waits for a board read before it goes on without, as with a server that doesn't answer. */
const CATCH_UP_MS = 5000;

/**
 * Subscribes to /events and patches the query cache. Mount once at the app root.
 * On (re)connect the board is refetched, so missed events are never a problem. While the page is hidden, the events are
 * held until it is shown (hiddenPage.ts), except for what a hidden page still shows: its pop-ups, badge and title.
 * It also says when the board has lost its server (`state/connection.ts`): see docs/features/live-sync.md#offline.
 */
export function useBoardEvents() {
  const queryClient = useQueryClient();
  useEffect(() => {
    let source: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    /** Attempts that failed since the last `ready`. */
    let failures = 0;
    /** Streams in a row that opened and were soon lost again. */
    let shortStreams = 0;
    let stopped = false;
    let connectedOnce = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let silenceTimer: ReturnType<typeof setTimeout> | undefined;
    let attemptTimer: ReturnType<typeof setTimeout> | undefined;
    /** When the stream was noticed to be broken, until the next `ready`. A new wait counts from its own start. */
    let downSince: number | null = null;
    const downFor = () => (downSince === null ? 0 : Date.now() - downSince);
    /** When the stream that is open said `ready`. */
    let readyAt: number | null = null;
    /** By the clock, not a timer: a hidden page's timers are slowed or stopped. */
    let lastHeard = Date.now();
    const quiet = () => Date.now() - lastHeard > QUIET_MS;
    const connection = useConnection.getState();
    const boardReads = followBoardReads(queryClient, earlyBoardRevision);
    const deviceReads = followDeviceReads(queryClient);
    const missed = new MissedEvents();

    const stopGrace = () => {
      clearTimeout(graceTimer);
      graceTimer = undefined;
    };
    // Only time on screen counts: a phone cuts a hidden page's connection, which says nothing of the server.
    const lost = () => {
      downSince ??= Date.now();
      if (readyAt !== null) shortStreams = Date.now() - readyAt < STEADY_MS ? shortStreams + 1 : 0;
      readyAt = null;
      // From here the attempts have their own limits: this would cut one short.
      clearTimeout(silenceTimer);
      connection.send("lost");
      if (!pageHidden()) graceTimer ??= setTimeout(() => connection.send("grace-over"), OFFLINE_GRACE_MS);
    };
    /** Every event, pings included, puts off the moment the stream counts as dead. */
    const heard = () => {
      lastHeard = Date.now();
      clearTimeout(silenceTimer);
      silenceTimer = setTimeout(reopen, SILENCE_MS);
    };
    const gather = gatheredReads(queryClient);
    const refetch = (keys: ReadonlyArray<QueryKey>) => {
      for (const queryKey of keys) void queryClient.invalidateQueries({ queryKey });
    };
    const readMissed = (gap: Gap) => {
      boardReads.resync();
      deviceReads.missed();
      // Away for longer than a blink: anything may have changed, the lists no event covers included.
      if (gap === "offline") void queryClient.invalidateQueries();
      // Down for a blink: any event may have been missed, so everything an event keeps fresh is read again. The stream
      // also ends when its board is archived, restored or deleted, which the boards list says.
      else refetch(RECONNECT_REFETCHES);
    };
    const onReady = (message: MessageEvent) => {
      failures = 0;
      downSince = null;
      readyAt = Date.now();
      clearTimeout(attemptTimer);
      stopGrace();
      // A hidden page never goes offline, however long it was away: when it last heard something says so.
      const longGap = isOffline() || quiet();
      connection.send("ready");
      heard();
      if (longGap || connectedOnce) {
        const gap = longGap ? "offline" : "blink";
        if (pageHidden()) {
          missed.lost(gap);
          deviceReads.missed();
          refetch([...SHOWN_WHILE_HIDDEN, ...followedWhileHidden().flatMap((type) => EVENT_REFETCHES[type] ?? [])]);
        } else readMissed(gap);
      } else {
        deviceReads.connected();
        boardReads.connected((JSON.parse(message.data as string) as { revision?: string }).revision ?? null);
      }
      connectedOnce = true;
    };
    /** Puts events in the cache and refetches what else they changed: the one that came, or all a hidden page missed. */
    const apply = (events: BoardEvent[], sailBefore: SailStatus | null) => {
      patchServerCopy<BoardSnapshot>(queryClient, queryKeys.board, (board) => events.reduce(applyBoardEvent, board));
      for (const event of events) boardReads.heard(event);
      if (events.some((event) => event.type === "devices.changed")) deviceReads.missed();
      const ofMachines = events.filter((event) => event.type === "fleet.changed");
      const others = events.filter((event) => event.type !== "fleet.changed");
      refetch(coveringKeys(others.flatMap((event) => refetchesOf(event, sailBefore))));
      if (ofMachines.length > 0) gather(ofMachines.flatMap((event) => refetchesOf(event, sailBefore)));
      for (const event of events) {
        // The server pairs every task.upserted with a task.detail_changed, so detail only listens to the latter.
        if (event.type === "task.detail_changed") {
          refetch([queryKeys.task(event.taskId), queryKeys.notStarting(event.taskId)]);
        }
        // Reset rather than invalidate: a failed refetch keeps stale data, and an open panel should show not found.
        if (event.type === "task.deleted") void queryClient.resetQueries({ queryKey: queryKeys.task(event.taskId) });
        // Added, removed or switched elsewhere (another window, a board brought in): the list follows.
        if (event.type === "providers.changed") {
          queryClient.setQueryData<AppSettings>(queryKeys.settings, (settings) =>
            settings ? withPendingSettingsWrites(queryClient, { ...settings, providers: event.providers }) : settings,
          );
        }
        // Set elsewhere, or filled in by another browser: every time on screen shows in the new zone, and the days and
        // weeks in Stats start at another hour.
        if (event.type === "time_zone.changed") {
          queryClient.setQueryData<AppSettings>(queryKeys.settings, (settings) =>
            settings ? withPendingSettingsWrites(queryClient, { ...settings, timeZone: event.timeZone }) : settings,
          );
        }
        // Restored from a backup: every cached task, setting and list may be another board's now.
        if (event.type === "board.reset") void queryClient.invalidateQueries();
      }
    };
    const onNotification = (event: Extract<BoardEvent, { type: "notification.created" }>) => {
      if (queryClient.getQueryData(queryKeys.notifications)) {
        patchServerCopy<NotificationList>(queryClient, queryKeys.notifications, (list) =>
          withCreated(list, event.notification, event.unread),
        );
      } else {
        refetch([queryKeys.notifications]);
      }
      deliverNotification(event.notification);
    };
    const onMessage = (message: MessageEvent) => {
      heard();
      const event = JSON.parse(message.data as string) as BoardEvent;
      if (event.type === "notification.created") return onNotification(event);
      if (pageHidden() && !isFollowedWhileHidden(event.type)) {
        missed.hold(event);
        if (event.type === "devices.changed" || event.type === "board.reset") deviceReads.missed();
        return refetch(refetchesWhileHidden(event));
      }
      const current = queryClient.getQueryData<BoardSnapshot>(queryKeys.board);
      if (current && eventMovesCards(current, event)) snapshotCardRects();
      apply([event], serverCopyOf<BoardSnapshot>(queryClient, queryKeys.board)?.sail ?? null);
    };
    // At once and without the cards sliding: the page is to open on the board as it is now.
    const applyMissed = () => {
      const { events, gap } = missed.take();
      if (events.length > 0) apply(events, null);
      if (gap) readMissed(gap);
    };
    const onVisibility = () => {
      if (pageHidden()) return stopGrace();
      applyMissed();
      if (downSince === null && !quiet()) return;
      // Give this attempt the whole wait.
      stopGrace();
      reopenNow();
    };
    const catchUp = async () => {
      applyMissed();
      // After a gap the board is being read, by this or since the page was shown.
      if (queryClient.getQueryState(queryKeys.board)?.fetchStatus !== "fetching") return;
      const read = queryClient.refetchQueries({ queryKey: queryKeys.board }, { cancelRefetch: false });
      await Promise.race([read, new Promise((resolve) => setTimeout(resolve, CATCH_UP_MS))]);
    };
    // The browser asks again by itself after a dropped connection, but only 3 seconds later, and never after an error
    // response (e.g. Vite's proxy while the dev server restarts). So every retry is made here.
    const onError = () => {
      const wasOpen = readyAt !== null;
      lost();
      clearTimeout(attemptTimer);
      if (source?.readyState === EventSource.CLOSED) {
        // An error response doesn't say which: a request does, and goes to sign in when the session is over. The board
        // itself may be gone (deleted, archived): the boards list says so, and the page then shows it closed. A dropped
        // connection needs neither: if it was one of these, the next attempt gets the error response.
        void api(SESSION_PATH).catch(() => {});
        void refetchAfterStreamClosed(queryClient);
      }
      source?.close();
      clearTimeout(retryTimer);
      retryTimer = setTimeout(connect, wasOpen ? reopenDelay(shortStreams) : reconnectDelay(failures, downFor()));
      if (!wasOpen) failures += 1;
    };
    // A request on a network that just changed can hang for minutes before the browser gives up on it.
    const limitAttempt = () => {
      clearTimeout(attemptTimer);
      attemptTimer = setTimeout(reopen, connectTimeout(downSince === null ? null : Date.now() - downSince));
    };
    const reopen = () => {
      lost();
      clearTimeout(retryTimer);
      connect();
    };
    /** Something changed that a new attempt may get through: don't wait out a retry's delay. */
    const reopenNow = () => {
      failures = 0;
      downSince = Date.now();
      reopen();
    };
    // The board can be on screen before the stream first opens. From then on losing the server counts, also when that was
    // already so: its grace starts now, as before there was no board to say it of.
    const onBoardRead = () => {
      if (connectedOnce) return;
      connection.send("shown");
      if (downSince === null) return;
      downSince = Date.now();
      stopGrace();
      lost();
    };
    // Going from Wi-Fi to mobile data says this too, and a server on this computer needs no network: whether a new
    // stream opens within the wait decides. When back on a network the old one may have survived: a new one costs nothing.
    const onNetworkChange = () => reopenNow();
    const open = () => {
      if (stopped) return;
      source?.close();
      source = new EventSource(eventsUrl());
      source.addEventListener("ping", heard);
      source.addEventListener("ready", onReady);
      source.addEventListener("message", onMessage);
      source.addEventListener("error", onError);
      limitAttempt();
    };
    // The stream names the page's board, as every request does (`boardReady`): opened on the server's default, it
    // would reconnect to another board once this one is archived. Until the server says, try again as a lost stream does.
    const connect = () => {
      if (boardKnown()) return open();
      void boardReady().then(open, () => {
        if (stopped) return;
        lost();
        clearTimeout(retryTimer);
        retryTimer = setTimeout(connect, reconnectDelay(failures, downFor()));
        failures += 1;
      });
    };

    connect();
    const stopWaiting = whenBoardRead(queryClient, onBoardRead);
    const stopWatching = onPageVisibility(onVisibility);
    const stopCatchingUp = catchUpWith(catchUp);
    window.addEventListener("offline", onNetworkChange);
    window.addEventListener("online", onNetworkChange);
    return () => {
      stopped = true;
      boardReads.stop();
      deviceReads.stop();
      stopWaiting();
      stopWatching();
      stopCatchingUp();
      window.removeEventListener("offline", onNetworkChange);
      window.removeEventListener("online", onNetworkChange);
      clearTimeout(retryTimer);
      clearTimeout(graceTimer);
      clearTimeout(silenceTimer);
      clearTimeout(attemptTimer);
      source?.close();
    };
  }, [queryClient]);
}

/** The agents' social network, for the hidden feed page. No event covers posts, so it polls while the page is open. */
export function useSocialFeed() {
  return useQuery({
    queryKey: queryKeys.socialFeed,
    queryFn: ({ signal }) => api<SocialFeed>("/api/social", { signal }),
    refetchInterval: 30_000,
  });
}

/** How often Stats asks again while machines are read, in case the event that says they answered came before the answer. */
const STATS_READING_MS = 30_000;

/**
 * Weekly stats for the stats page. Only a new time zone and what machines answered since it opened are pushed to them, so
 * they are read when the page opens, when the period or projects change (a new key) and when the window regains focus.
 */
function statsQuery(weeks: StatsPeriod, projectIds: ReadonlyArray<string>) {
  return {
    queryKey: queryKeys.stats(weeks, projectIds),
    queryFn: ({ signal }: { signal: AbortSignal }) => {
      const query = new URLSearchParams({ weeks: String(weeks) });
      if (projectIds.length) query.set("projectIds", projectIds.join(","));
      return api<StatsResponse>(`/api/stats?${query}`, { signal });
    },
    // Long enough for the page to take the answer of a read started as it opened (`loadStats`) and not ask again.
    staleTime: 2_000,
    // A project that no longer exists answers 404 for good; one retry is for everything else.
    retry: (failures: number, error: Error) => !(error instanceof ApiError && error.status === 404) && failures < 1,
  };
}

/** Asks for the stats as the page is being opened, so the answer is on its way while the window is drawn. */
export const loadStats = (queryClient: QueryClient, weeks: StatsPeriod, projectIds: ReadonlyArray<string>): void =>
  void queryClient.prefetchQuery(statsQuery(weeks, projectIds));

/** How often the open page asks again: only while machines are being read. */
export const statsPollMs = (data: Pick<StatsResponse, "readingMachines"> | undefined): number | false =>
  data?.readingMachines ? STATS_READING_MS : false;

export function useStats(weeks: StatsPeriod, projectIds: ReadonlyArray<string>) {
  return useQuery({
    ...statsQuery(weeks, projectIds),
    refetchOnWindowFocus: "always",
    refetchInterval: (query) => statsPollMs(query.state.data),
    // Keeps the old charts up (dimmed by the page) while another period or project loads.
    placeholderData: (previous) => previous,
  });
}
