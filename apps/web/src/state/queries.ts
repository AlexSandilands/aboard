import {
  MOVED_TASKS_PATH,
  type MovedAwayNow,
  SESSION_PATH,
  type SessionInfo,
  type ModelPricesStatus,
  type AgentHarness,
  type AgentCliStatus,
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
  type BackupStatus,
  CLOUD_BACKUPS_PATH,
  type CloudBackups,
  type BoardEvent,
  type BoardSnapshot,
  type FsBrowseResult,
  type IconCandidate,
  type IntegrationsStatus,
  type PrFixInfo,
  type MergeWarning,
  type NotificationList,
  type SkillInfo,
  type SkillSyncStatus,
  type SocialFeed,
  type StatsPeriod,
  type StatsResponse,
  type ProviderLimitsResponse,
  type MachinePick,
  type SessionLaunchOptions,
  type MoveCheck,
  type T3LaunchOptions,
  type T3ModelCatalog,
  type T3ProjectCandidate,
  type TaskDetail,
  type TaskSummary,
  type TrashedTask,
  type TerminalInfo,
  type TaskTemplate,
  type ProvidersStatus,
} from "@repo/contracts";
import { useMutation, useQueries, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo } from "react";
import { taskActiveRun, taskActiveRuns } from "~/components/sail/sail.logic";
import { projectHasOrchestrateWork } from "~/components/sail/orchestrate.logic";
import { followupEpicBranch } from "~/components/handoff/handoff.logic";
import { deliverNotification } from "~/components/notifications/delivery";
import { withCreated } from "~/components/notifications/notifications.logic";
import { agentClisOf, withT3Status } from "~/components/settings/providers.logic";
import { overridingProjects, type ProjectOverrideField } from "~/components/settings/settingsScope.logic";
import { ApiError, api, eventsUrl } from "~/lib/api";
import { clockOf, type BoardClock } from "~/lib/boardClock.logic";
import { loadServerRole, servedFromCloud } from "~/lib/serverRole";
import { snapshotCardRects } from "~/components/board/cardMotion";
import { applyBoardEvent, eventMovesCards } from "./boardReducer";
import { isOffline, useConnection } from "./connection";
import { OFFLINE_GRACE_MS, SILENCE_MS, reconnectDelay } from "./connection.logic";
import { SETTINGS_QUERY_KEY, withPendingSettingsWrites } from "./settingsWrites";

export const queryKeys = {
  board: ["board"] as const,
  archivedTasks: ["archivedTasks"] as const,
  movedTasks: ["movedTasks"] as const,
  oldBoards: ["oldBoards"] as const,
  trash: ["trash"] as const,
  task: (id: string) => ["task", id] as const,
  settings: SETTINGS_QUERY_KEY,
  integrations: ["integrations"] as const,
  backupStatus: ["backupStatus"] as const,
  backupSetupInfo: ["backupSetupInfo"] as const,
  cloudBackups: ["cloudBackups"] as const,
  skillSync: ["skillSync"] as const,
  notifications: ["notifications"] as const,
  socialFeed: ["socialFeed"] as const,
  stats: (weeks: StatsPeriod, projectIds: ReadonlyArray<string>) => ["stats", weeks, projectIds.join(",")] as const,
  /** Keyed by the providers read, so switching one on or off reads again. */
  providerLimits: (providers: ReadonlyArray<AgentHarness>) => ["providerLimits", providers.join(",")] as const,
  t3Projects: ["t3Projects"] as const,
  iconCandidates: (projectId: string) => ["iconCandidates", projectId] as const,
  fsBrowse: (path: string) => ["fsBrowse", path] as const,
  t3LaunchOptions: (taskId: string) => ["t3LaunchOptions", taskId] as const,
  projectT3LaunchOptions: (projectId: string) => ["projectT3LaunchOptions", projectId] as const,
  t3Models: ["t3Models"] as const,
  skills: (projectId: string | null) => ["skills", projectId] as const,
  sail: ["sail"] as const,
  /** Every scope's query, for invalidation. */
  sailScopeAll: ["sailScope"] as const,
  /** The board scope when `projectId` is null. */
  sailScope: (projectId: string | null) => ["sailScope", projectId] as const,
  /** Every switch that is set at any scope; under the scope prefix so each sail change refreshes it. */
  sailModes: ["sailScope", "modes"] as const,
  /** An epic's scope, under its project's. */
  sailEpicScope: (projectId: string, epicId: string) => ["sailScope", projectId, epicId] as const,
  /** Every runs query, for invalidation. */
  sailRunsAll: ["sailRuns"] as const,
  sailOrchestrateAll: ["sailOrchestrate"] as const,
  sailOrchestrate: (projectId: string) => ["sailOrchestrate", projectId] as const,
  sailRuns: (scope: SailRunsScope) => ["sailRuns", scope] as const,
  terminal: ["terminal"] as const,
  modelPrices: ["modelPrices"] as const,
  /** The full detection; also the prefix of the CLI-only one, so invalidating it refreshes both. */
  providers: ["providers"] as const,
  providerClis: ["providers", "cli"] as const,
  agentModels: ["agentModels"] as const,
  userMcpServers: (provider: string) => ["providers", "mcpServers", provider] as const,
  sessionLaunchOptions: (taskId: string) => ["sessionLaunchOptions", taskId] as const,
  /** Where a task on Any machine would go if it started now (`["machinePick", taskId]`). */
  machinePick: (taskId: string) => ["machinePick", taskId] as const,
  prFix: (linkId: string, harness: string | null) => ["prFix", linkId, harness] as const,
  mergeWarning: (linkId: string) => ["mergeWarning", linkId] as const,
  templates: ["templates"] as const,
  /** Prefix of every project's recurring rules query. */
  recurring: ["recurring"] as const,
  recurringRules: (projectId: string) => ["recurring", projectId] as const,
  customAutomations: ["customAutomations"] as const,
  /** Every draft agents wrote, and each one (`["automationDrafts", id]`). */
  automationDrafts: ["automationDrafts"] as const,
  digests: ["digests"] as const,
  suggestions: ["suggestions"] as const,
  fleet: ["fleet"] as const,
  hostedRunner: ["hostedRunner"] as const,
  boards: ["boards"] as const,
  movePreview: (direction: string) => ["movePreview", direction] as const,
  currentMove: ["currentMove"] as const,
  migrationPreview: ["migrationPreview"] as const,
  currentMigration: ["currentMigration"] as const,
  serverMovePreview: ["serverMovePreview"] as const,
  currentServerMove: ["currentServerMove"] as const,
};

/** Marks a Where it runs save in flight, so the event stream doesn't refetch the switches between its writes. */
export const WHERE_MUTATION_KEY = ["sailWhere"] as const;

export type SailRunsScope = { taskId: string } | { projectId: string };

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
 * Every listed project's automations at once, for where each automation is on in Settings → Sail. Shares its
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

/** A task's or project's runs, newest first. Invalidated by every sail.changed. */
export function useSailRuns(scope: SailRunsScope | null) {
  return useQuery({
    queryKey: queryKeys.sailRuns(scope ?? { taskId: "" }),
    queryFn: ({ signal }) => {
      const query = new URLSearchParams(scope ?? {});
      return api<SailRun[]>(`/api/sail/runs?${query}`, { signal });
    },
    enabled: !!scope,
  });
}

/**
 * Orchestrate in one project, for its section of the lane popover. Refetched on sail.changed and on task changes
 * (they decide whether it is idle) while open, and once a minute for what moves with the clock (quiet hours, caps).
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
 * Whether a cloud server serves this board, so nothing runs where the server is (docs/features/cortex.md). False until
 * it has answered, which `main.tsx` asks for before the first render.
 */
export function useInCloud(): boolean {
  return useQuery(serverRoleQuery).data === "cortex";
}

/**
 * Whether a cloud server let this browser in for being on its own computer (`local` sign-in, ADR 0041): there is then no
 * sign-in to leave. False on a board; undefined on a cloud server until it has answered.
 */
export function useLetInLocally(): boolean | undefined {
  const inCloud = useInCloud();
  const session = useSessionInfo();
  if (inCloud && session.isPending) return undefined;
  return session.data?.local === true;
}

/** What a cloud server says of this browser's credential and how its owner signs in. Never asked on a board. */
export function useSessionInfo() {
  const inCloud = useInCloud();
  return useQuery({
    queryKey: ["session"],
    queryFn: ({ signal }) => api<SessionInfo>(SESSION_PATH, { signal }),
    enabled: inCloud,
    staleTime: Infinity,
  });
}

const serverRoleQuery = { queryKey: ["server-role"], queryFn: loadServerRole, networkMode: "always" } as const;

/**
 * Whether to ask the server about the computer it is on: not in the cloud, which has nothing to tell, and not before
 * the role is known. A server that can't say its role is asked anyway.
 */
function useOnComputer(): boolean {
  const { data, isError } = useQuery(serverRoleQuery);
  return data ? data !== "cortex" : isError;
}

/** The whole board: projects, task summaries and T3 status. Kept live by useBoardEvents. */
export function useBoard() {
  return useQuery(boardQuery);
}

const boardQuery = {
  queryKey: queryKeys.board,
  queryFn: ({ signal }: { signal: AbortSignal }) => api<BoardSnapshot>("/api/board", { signal }),
};

/** The board's project ids in lane order; re-renders only when they change. */
export function useProjectIds(): ReadonlyArray<string> | undefined {
  return useQuery({ ...boardQuery, select: (board) => board.projects.map((p) => p.id) }).data;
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
 * The epic's branch while a Done task's code is only there (see followupEpicBranch), for its card chip and its
 * follow-up hand-off; re-renders only when it changes.
 */
export function useFollowupEpicBranch(
  task: Pick<TaskSummary, "kind" | "status" | "resolution" | "integrationBranch" | "parent">,
): string | null {
  return useQuery({ ...boardQuery, select: (board) => followupEpicBranch(task, board.tasks) }).data ?? null;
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

/** The trash, for Settings → Recently deleted. Invalidated by every task.deleted and task.upserted (a restore). */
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

/** The task's detail from the cache, or fetched when it isn't there: for menus that act on a card, which has none. */
export function fetchTaskDetail(queryClient: QueryClient, taskId: string) {
  return queryClient.fetchQuery({
    ...taskDetailQuery(taskId),
    staleTime: 30_000,
  });
}

/** Every task template, board-wide and per project. Changed only from the UI, so mutations refetch it. */
export function useTemplates() {
  return useQuery({
    queryKey: queryKeys.templates,
    queryFn: ({ signal }) => api<TaskTemplate[]>("/api/templates", { signal }),
    // No SSE event covers templates, so refetch whenever a picker or Settings mounts.
    staleTime: 0,
  });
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
      operationModels: op && settings.operationModels[op] ? { [op]: settings.operationModels[op] } : {},
      mcpProvider: settings.mcpProvider,
    }),
    [op],
  );
  return useSettingsSelect(select);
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

/** Where usage estimates' prices come from: LiteLLM's fetched list or the built-in table. */
export function useModelPrices(enabled = true) {
  return useQuery({
    queryKey: queryKeys.modelPrices,
    queryFn: ({ signal }) => api<ModelPricesStatus>("/api/model-prices", { signal }),
    enabled,
    staleTime: 30_000,
  });
}

/** What "Open in terminal" runs here. Read again whenever settings change it, as its preview follows the setting. */
export function useTerminalInfo(enabled = true) {
  return useQuery({
    queryKey: queryKeys.terminal,
    queryFn: ({ signal }) => api<TerminalInfo>("/api/terminal", { signal }),
    enabled,
  });
}

/**
 * Every provider as detected here: its CLI, MCP registration, T3 Code's status and the models scan. The one detection
 * source, shared by Settings → Agents → Providers and every menu that offers a provider. The server answers from its last
 * check, running a new one behind it after a minute; Re-check waits for a new one (and looks for T3 Code again), and
 * providers.changed (the list changed, or a check found something new) asks again.
 * T3 Code's part follows integrations.changed without a refetch.
 */
export function useProviders(enabled = true) {
  const onComputer = useOnComputer();
  return useQuery({
    queryKey: queryKeys.providers,
    queryFn: ({ signal }) => api<ProvidersStatus>("/api/providers", { signal }),
    staleTime: 60_000,
    enabled: onComputer && enabled,
  });
}

/**
 * Whether the board can start each CLI here: the providers' CLI checks. The hand-off menus also leave out providers
 * the user didn't add (handoffClis). Shared by every card.
 */
export function useAgentClis(): { data: AgentCliStatus[] | undefined } {
  const inCloud = useInCloud();
  const onComputer = useOnComputer();
  const clis = useQuery({
    queryKey: queryKeys.providerClis,
    // Only the CLI checks: the menus mustn't wait on `claude mcp list` or the model scans.
    queryFn: ({ signal }) => api<ProvidersStatus>("/api/providers?parts=cli", { signal }),
    staleTime: 60_000,
    enabled: onComputer,
  });
  return { data: agentClisOf(clis.data, inCloud) };
}

/**
 * The models each CLI lists, for the pickers on the Models page. The server asks the CLIs (a few seconds) and
 * keeps the answer, asking again behind it after ten minutes, so this runs only where it is `enabled`; Rescan waits
 * for a new scan.
 */
const agentModelsQuery = {
  queryKey: queryKeys.agentModels,
  queryFn: ({ signal }: { signal: AbortSignal }) => api<AgentModels>("/api/agent-models", { signal }),
  // A scan that failed comes back as a reply with an error; the server doesn't keep it, so neither does this.
  staleTime: (query: { state: { data?: AgentModels } }) =>
    query.state.data?.harnesses.some((h) => h.error) ? 0 : 10 * 60_000,
};

export function useAgentModels(enabled: boolean) {
  const onComputer = useOnComputer();
  return useQuery({ ...agentModelsQuery, enabled: onComputer && enabled });
}

/**
 * The MCP servers the user set up in a provider's CLI, as it lists them (`servers: null` when it can't say), for the
 * warnings that a server a ticket system or automation names isn't there. Off with no provider.
 */
export function useUserMcpServers(provider: AgentHarness | null) {
  const onComputer = useOnComputer();
  return useQuery({
    queryKey: queryKeys.userMcpServers(provider ?? ""),
    queryFn: ({ signal }) => api<{ servers: string[] | null }>(`/api/providers/${provider}/mcp-servers`, { signal }),
    enabled: onComputer && provider !== null,
    staleTime: 60_000,
  });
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

/** The board skill's install state per harness. Read on focus too: the user edits the files outside the board. */
export function useSkillSync() {
  return useQuery({
    queryKey: queryKeys.skillSync,
    queryFn: ({ signal }) => api<SkillSyncStatus>("/api/skill-sync", { signal }),
    staleTime: 0,
    refetchOnWindowFocus: true,
  });
}

/** The last git backup run. Polled while shown, quickly while a run is in progress. */
export function useBackupStatus() {
  return useQuery({
    queryKey: queryKeys.backupStatus,
    queryFn: ({ signal }) => api<BackupStatus>("/api/backup/status", { signal }),
    refetchInterval: (query) => (query.state.data?.running ? 1000 : 15_000),
  });
}

/** How a cloud server's bucket and GitHub backup are doing. Polled while shown. */
export function useCloudBackups(enabled = true) {
  return useQuery({
    queryKey: queryKeys.cloudBackups,
    queryFn: ({ signal }) => api<CloudBackups>(CLOUD_BACKUPS_PATH, { signal }),
    enabled,
    refetchInterval: 15_000,
  });
}

/** Images in the project's folder, for the icon picker's Image tab; only asked for while that tab is showing. */
export function useIconCandidates(projectId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.iconCandidates(projectId ?? ""),
    queryFn: ({ signal }) =>
      api<IconCandidate[]>(`/api/projects/${encodeURIComponent(projectId ?? "")}/icon-candidates`, { signal }),
    enabled: enabled && !!projectId,
    // The folder changes under the board, so a reopened picker looks again.
    staleTime: 0,
  });
}

export function useT3ProjectCandidates(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.t3Projects,
    queryFn: ({ signal }) => api<T3ProjectCandidate[]>("/api/integrations/t3/projects", { signal }),
    enabled,
    staleTime: 0,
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
 * for a session that writes code moving a started task to another machine (#234): that machine's options.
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

const projectT3LaunchOptionsQuery = (projectId: string) => ({
  queryKey: queryKeys.projectT3LaunchOptions(projectId),
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    api<T3LaunchOptions>(`/api/projects/${encodeURIComponent(projectId)}/t3-launch-options`, { signal }),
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

/** The same for a thread about a whole project (Suggest epics). */
export function useProjectT3LaunchOptions(projectId: string | null) {
  return useQuery({
    ...projectT3LaunchOptionsQuery(projectId ?? ""),
    enabled: !!projectId,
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
 * Where a cloud board's task on Any machine would go if it started now, or why no machine can take it
 * (fleet.md#any-machine). Machines' readings come with their heartbeat, not as events, so it is read again each minute
 * while shown.
 */
export function useMachinePickPreview(taskId: string, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.machinePick(taskId),
    queryFn: ({ signal }) =>
      api<{ pick: MachinePick | null }>(`/api/tasks/${encodeURIComponent(taskId)}/machine-pick`, { signal }).then(
        (r) => r.pick,
      ),
    enabled,
    staleTime: 15_000,
    refetchInterval: enabled ? 60_000 : false,
    retry: false,
  });
}

/**
 * CLIs, branches and the tier's models for the new-session dialog. Cached briefly like T3's (see
 * usePrefetchSessionLaunchOptions) but always refreshed when the dialog opens.
 */
export function useSessionLaunchOptions(taskId: string | null, handoffId?: string | null, on?: string | null) {
  return useQuery({ ...sessionLaunchOptionsQuery(taskId ?? "", handoffId, on), enabled: !!taskId, staleTime: 0 });
}

/**
 * Whether a started task can move to `to` (a machine's id, or `here`) for a session that writes code (#234), read as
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
  return (target: { taskId: string } | { projectId: string }) => {
    const staleTime = LAUNCH_OPTIONS_PREFETCH_STALE_MS;
    if ("taskId" in target) void queryClient.prefetchQuery({ ...t3LaunchOptionsQuery(target.taskId), staleTime });
    else void queryClient.prefetchQuery({ ...projectT3LaunchOptionsQuery(target.projectId), staleTime });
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

/** Directory listing for the add-project folder browser. Empty path = home directory. */
export function useFsBrowse(path: string, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.fsBrowse(path),
    queryFn: ({ signal }) => api<FsBrowseResult>(`/api/fs/browse?path=${encodeURIComponent(path)}`, { signal }),
    enabled,
    staleTime: 10_000,
    retry: false,
  });
}

/**
 * Subscribes to /events and patches the query cache. Mount once at the app root.
 * On (re)connect the board is refetched, so missed events are never a problem.
 * A cloud board also says when it has lost its server (`state/connection.ts`): see docs/features/live-sync.md#offline.
 */
export function useBoardEvents() {
  const queryClient = useQueryClient();
  useEffect(() => {
    let source: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    let connectedOnce = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let silenceTimer: ReturnType<typeof setTimeout> | undefined;
    const connection = useConnection.getState();

    const lost = () => {
      if (!servedFromCloud()) return;
      connection.send("lost");
      graceTimer ??= setTimeout(() => connection.send("grace-over"), OFFLINE_GRACE_MS);
    };
    /** Every event, pings included, puts off the moment the stream counts as dead. */
    const heard = () => {
      clearTimeout(silenceTimer);
      if (servedFromCloud()) silenceTimer = setTimeout(reopen, SILENCE_MS);
    };
    const onReady = () => {
      failures = 0;
      clearTimeout(graceTimer);
      graceTimer = undefined;
      const wasOffline = isOffline();
      if (servedFromCloud()) connection.send("ready");
      heard();
      if (wasOffline) {
        // Away for longer than a blink: anything may have changed, the lists no event covers included.
        void queryClient.invalidateQueries();
      } else if (connectedOnce) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.board });
        // The stream ends when its board is archived, restored or deleted.
        void queryClient.invalidateQueries({ queryKey: queryKeys.boards });
        void queryClient.invalidateQueries({ queryKey: queryKeys.archivedTasks });
        void queryClient.invalidateQueries({ queryKey: queryKeys.trash });
        void queryClient.invalidateQueries({ queryKey: ["task"] });
        void queryClient.invalidateQueries({ queryKey: queryKeys.sailScopeAll });
        void queryClient.invalidateQueries({ queryKey: queryKeys.sailRunsAll });
        void queryClient.invalidateQueries({ queryKey: queryKeys.sailOrchestrateAll });
        void queryClient.invalidateQueries({ queryKey: queryKeys.sail });
        void queryClient.invalidateQueries({ queryKey: queryKeys.notifications });
        void queryClient.invalidateQueries({ queryKey: queryKeys.digests });
        // A cloud board's time zone may have changed, and with it every time shown.
        void queryClient.invalidateQueries({ queryKey: queryKeys.settings });
        void queryClient.invalidateQueries({ queryKey: ["stats"] });
      }
      connectedOnce = true;
    };
    const onMessage = (message: MessageEvent) => {
      heard();
      const event = JSON.parse(message.data as string) as BoardEvent;
      const current = queryClient.getQueryData<BoardSnapshot>(queryKeys.board);
      if (current && eventMovesCards(current, event)) snapshotCardRects();
      queryClient.setQueryData<BoardSnapshot>(queryKeys.board, (board) =>
        board ? applyBoardEvent(board, event) : board,
      );
      // The server pairs every task.upserted with a task.detail_changed, so detail only listens to the latter.
      if (event.type === "task.detail_changed") {
        void queryClient.invalidateQueries({ queryKey: queryKeys.task(event.taskId) });
      }
      // Reset rather than invalidate: a failed refetch keeps stale data, and an open panel should show not found.
      if (event.type === "task.deleted") {
        void queryClient.resetQueries({ queryKey: queryKeys.task(event.taskId) });
        // Its notifications went with it, read or not.
        void queryClient.invalidateQueries({ queryKey: queryKeys.notifications });
      }
      // Inactive (Show archived off) queries are only marked stale, not refetched.
      if (event.type === "task.upserted" || event.type === "task.deleted") {
        void queryClient.invalidateQueries({ queryKey: queryKeys.archivedTasks });
        void queryClient.invalidateQueries({ queryKey: queryKeys.trash });
        // A rule's "last task" line follows that task (done, archived).
        void queryClient.invalidateQueries({ queryKey: queryKeys.recurring });
        // Whether Orchestrate has anything to look at follows the project's tasks.
        void queryClient.invalidateQueries({ queryKey: queryKeys.sailOrchestrateAll });
      }
      // Also sent when a switch or config changes, so another window's edit refreshes the lanes' scopes.
      if (event.type === "sail.changed") {
        // Each write of a Where it runs edit publishes this; refetching the scopes between them would show the edit
        // half done, and its config writes merge into the cached scope. The edit refetches them once every write is in.
        if (queryClient.isMutating({ mutationKey: WHERE_MUTATION_KEY }) === 0) {
          void queryClient.invalidateQueries({ queryKey: queryKeys.sailScopeAll });
        }
        void queryClient.invalidateQueries({ queryKey: queryKeys.sailRunsAll });
        void queryClient.invalidateQueries({ queryKey: queryKeys.sailOrchestrateAll });
        void queryClient.invalidateQueries({ queryKey: queryKeys.sail });
        void queryClient.invalidateQueries({ queryKey: queryKeys.recurring });
        void queryClient.invalidateQueries({ queryKey: queryKeys.customAutomations });
        // An agent drafted an automation, or one was imported or dismissed.
        void queryClient.invalidateQueries({ queryKey: queryKeys.automationDrafts });
        // A digest is made, read or dropped.
        void queryClient.invalidateQueries({ queryKey: queryKeys.digests });
      }
      if (event.type === "notification.created") {
        if (queryClient.getQueryData(queryKeys.notifications)) {
          queryClient.setQueryData<NotificationList>(queryKeys.notifications, (list) =>
            list ? withCreated(list, event.notification, event.unread) : list,
          );
        } else {
          void queryClient.invalidateQueries({ queryKey: queryKeys.notifications });
        }
        deliverNotification(event.notification, event.popup);
      }
      // Read elsewhere (another window, the REST API), or removed with their task.
      if (event.type === "notifications.changed") {
        void queryClient.invalidateQueries({ queryKey: queryKeys.notifications });
      }
      if (event.type === "integrations.changed") {
        void queryClient.invalidateQueries({ queryKey: queryKeys.integrations });
        // Patched rather than invalidated: refetching would re-run the CLI and MCP checks on every flip of T3's status.
        queryClient.setQueryData<ProvidersStatus>(queryKeys.providers, (status) => withT3Status(status, event.t3));
      }
      if (event.type === "suggestions.changed") {
        void queryClient.invalidateQueries({ queryKey: queryKeys.suggestions });
      }
      // A machine was added, changed or removed, or its connection or install moved on.
      if (event.type === "fleet.changed") {
        void queryClient.invalidateQueries({ queryKey: queryKeys.fleet });
        // What a task on Any machine would pick follows the machines.
        void queryClient.invalidateQueries({ queryKey: ["machinePick"] });
        // A machine connecting or dropping changes what Sail settings say of it.
        void queryClient.invalidateQueries({ queryKey: [...queryKeys.sail, "fleet"] });
      }
      // A board was made, renamed, archived, restored or deleted.
      if (event.type === "boards.changed") {
        void queryClient.invalidateQueries({ queryKey: queryKeys.boards });
      }
      if (event.type === "runner.changed") {
        void queryClient.invalidateQueries({ queryKey: queryKeys.hostedRunner });
      }
      // Added, removed or switched elsewhere (another window, the migration's detection pass): the list follows, and
      // detection runs again since a new CLI path or provider changes what it checks.
      if (event.type === "providers.changed") {
        queryClient.setQueryData<AppSettings>(queryKeys.settings, (settings) =>
          settings ? withPendingSettingsWrites(queryClient, { ...settings, providers: event.providers }) : settings,
        );
        void queryClient.invalidateQueries({ queryKey: queryKeys.providers });
        void queryClient.invalidateQueries({ queryKey: queryKeys.agentModels });
        // What a machine is ready for goes by the providers in use.
        void queryClient.invalidateQueries({ queryKey: queryKeys.fleet });
      }
      // Set elsewhere, or filled in by another browser: every time on screen shows in the new zone, and the days and
      // weeks in Stats start at another hour.
      if (event.type === "time_zone.changed") {
        queryClient.setQueryData<AppSettings>(queryKeys.settings, (settings) =>
          settings ? withPendingSettingsWrites(queryClient, { ...settings, timeZone: event.timeZone }) : settings,
        );
        void queryClient.invalidateQueries({ queryKey: ["stats"] });
      }
      // Restored from a backup: every cached task, setting and list may be another board's now.
      if (event.type === "board.reset") void queryClient.invalidateQueries();
    };
    // EventSource retries a dropped connection itself, but an error response (e.g. Vite's proxy while
    // the dev server restarts) closes it for good, leaving the board silently stale. Reopen it then.
    const onError = () => {
      lost();
      if (source?.readyState !== EventSource.CLOSED) return;
      // An error response doesn't say which: a request does, and goes to sign in when the session is over.
      if (servedFromCloud()) void api(SESSION_PATH).catch(() => {});
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => void connect(), reconnectDelay(failures));
      failures += 1;
    };
    const reopen = () => {
      lost();
      clearTimeout(retryTimer);
      void connect();
    };
    const onOffline = () => {
      if (servedFromCloud()) connection.send("network-lost");
    };
    // Back on a network: don't wait out the browser's own delay. The stream may even have survived, and then a new one
    // costs nothing.
    const onOnline = () => {
      if (servedFromCloud()) reopen();
    };
    let closed = false;
    const connect = async () => {
      // Known before the first event, which is what starts the watch on a cloud board's connection. A server that
      // doesn't answer is asked again by the next try.
      const role = await loadServerRole().catch(() => null);
      // The first question may have failed while the page loaded; what reads the role must learn this answer too.
      if (role) queryClient.setQueryData(serverRoleQuery.queryKey, role);
      if (closed) return;
      source?.close();
      source = new EventSource(eventsUrl());
      source.addEventListener("ping", heard);
      source.addEventListener("ready", onReady);
      source.addEventListener("message", onMessage);
      source.addEventListener("error", onError);
    };

    void connect();
    window.addEventListener("offline", onOffline);
    window.addEventListener("online", onOnline);
    return () => {
      closed = true;
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", onOnline);
      clearTimeout(retryTimer);
      clearTimeout(graceTimer);
      clearTimeout(silenceTimer);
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

/**
 * Weekly stats for the stats page. Only a new time zone is pushed to them, so they are read when the page opens, when
 * the period or projects change (a new key) and when the window regains focus.
 */
export function useStats(weeks: StatsPeriod, projectIds: ReadonlyArray<string>) {
  return useQuery({
    queryKey: queryKeys.stats(weeks, projectIds),
    queryFn: ({ signal }) => {
      const query = new URLSearchParams({ weeks: String(weeks) });
      if (projectIds.length) query.set("projectIds", projectIds.join(","));
      return api<StatsResponse>(`/api/stats?${query}`, { signal });
    },
    staleTime: 0,
    refetchOnWindowFocus: "always",
    // A project that no longer exists answers 404 for good; one retry is for everything else.
    retry: (failures, error) => !(error instanceof ApiError && error.status === 404) && failures < 1,
    // Keeps the old charts up (dimmed by the page) while another period or project loads.
    placeholderData: (previous) => previous,
  });
}

/**
 * Every enabled provider's plan limits (docs/features/plan-limits.md), read each time the Stats page opens. The server
 * keeps each read for five minutes, so opening the page again is cheap; nothing polls in the background.
 */
export function useProviderLimits(providers: ReadonlyArray<AgentHarness>) {
  return useQuery({
    queryKey: queryKeys.providerLimits(providers),
    queryFn: ({ signal }) => api<ProviderLimitsResponse>("/api/provider-limits", { signal }),
    enabled: providers.length > 0,
    staleTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  });
}

/** Refresh: reads every provider's CLI again (at most once a minute; the answer's `refreshAfter` says when next). */
export function useRefreshProviderLimits(providers: ReadonlyArray<AgentHarness>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api<ProviderLimitsResponse>("/api/provider-limits?refresh=1"),
    // Nothing on the board changes, so no event carries the answer: it goes into the cache here.
    onSuccess: (data) => queryClient.setQueryData(queryKeys.providerLimits(providers), data),
  });
}
