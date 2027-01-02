import type { StatsPeriod } from "@repo/contracts";
import { SETTINGS_QUERY_KEY } from "./settingsWrites";

/** Every query's key. Kept apart from the hooks so the live-sync logic can be tested without React. */
export const queryKeys = {
  board: ["board"] as const,
  /** What the server says of this browser: who it is, and whether it can manage Cortex. */
  session: ["session"] as const,
  archivedTasks: ["archivedTasks"] as const,
  /** Every search in descriptions, for invalidation. */
  descriptionSearchAll: ["descriptionSearch"] as const,
  descriptionSearch: (text: string, archived: boolean) => ["descriptionSearch", text, archived] as const,
  archivedProjects: ["archivedProjects"] as const,
  movedTasks: ["movedTasks"] as const,
  oldBoards: ["oldBoards"] as const,
  boardFiles: ["boardFiles"] as const,
  trash: ["trash"] as const,
  task: (id: string) => ["task", id] as const,
  settings: SETTINGS_QUERY_KEY,
  integrations: ["integrations"] as const,
  backups: ["backups"] as const,
  /** What of the setup guide is there, which its button and Settings' dots go by (state/setup.ts). */
  setup: ["setup"] as const,
  cortexUpdate: ["cortexUpdate"] as const,
  /** What the backup repository holds: its boards, their history and how a backup differs. */
  backupRepository: ["backupRepository"] as const,
  notifications: ["notifications"] as const,
  socialFeed: ["socialFeed"] as const,
  stats: (weeks: StatsPeriod, projectIds: ReadonlyArray<string>) => ["stats", weeks, projectIds.join(",")] as const,
  /** Keyed by the providers read, so switching one on or off reads again. */
  iconCandidates: (projectId: string, machineId: string) => ["iconCandidates", projectId, machineId] as const,
  projectBranches: (projectId: string, search: string) => ["projectBranches", projectId, search] as const,
  fsBrowse: (machineId: string, path: string) => ["fsBrowse", machineId, path] as const,
  t3LaunchOptions: (taskId: string) => ["t3LaunchOptions", taskId] as const,
  t3Models: ["t3Models"] as const,
  skills: (projectId: string | null) => ["skills", projectId] as const,
  /** The board's skills, Settings › Skills (state/skills.ts). */
  skillLibrary: ["skillLibrary"] as const,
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
  /** The full detection; also the prefix of the CLI-only one, so invalidating it refreshes both. */
  agentModels: ["agentModels"] as const,
  sessionLaunchOptions: (taskId: string) => ["sessionLaunchOptions", taskId] as const,
  planningOptions: (projectId: string, kind: "t3" | "session", machineId: string | null) =>
    ["planningOptions", projectId, kind, machineId] as const,
  /** Every pick preview, for invalidation. */
  machinePickAll: ["machinePick"] as const,
  /** Where a task the board picks a machine for would go if it started now; without `runOn`, for any choice it had. */
  machinePick: (taskId: string, runOn?: string) =>
    runOn === undefined ? (["machinePick", taskId] as const) : (["machinePick", taskId, runOn] as const),
  /** The picks of every Planned task at once, which their cards read. Under the prefix, and no task's id. */
  plannedPicks: ["machinePick", "planned"] as const,
  notStartingAll: ["notStarting"] as const,
  /** Why Sail isn't starting a planned task flagged for it. */
  notStarting: (taskId: string) => ["notStarting", taskId] as const,
  prFix: (linkId: string, harness: string | null) => ["prFix", linkId, harness] as const,
  mergeWarning: (linkId: string) => ["mergeWarning", linkId] as const,
  /** Prefix of every project's recurring rules query. */
  recurring: ["recurring"] as const,
  recurringRules: (projectId: string) => ["recurring", projectId] as const,
  customAutomations: ["customAutomations"] as const,
  suggestions: ["suggestions"] as const,
  fleet: ["fleet"] as const,
  /** Every machine's provider report, by the parts read (`["machineProviders", "providers,models"]`). */
  machineProviders: ["machineProviders"] as const,
  boards: ["boards"] as const,
  serverMovePreview: ["serverMovePreview"] as const,
  currentServerMove: ["currentServerMove"] as const,
};

export type SailRunsScope = { taskId: string } | { projectId: string };
