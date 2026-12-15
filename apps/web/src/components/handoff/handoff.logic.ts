import {
  LAUNCHABLE_HARNESSES,
  cliSessionAvailability,
  clampRuntimeMode,
  defaultBaseRef,
  type AgentCliStatus,
  type AgentHarness,
  type AppSettings,
  type CustomHandoffWorkspace,
  type PlanSkillRef,
  providerActive,
  providerOfHarness,
  type Project,
  type T3IntegrationStatus,
  type T3LaunchModel,
  type T3LaunchOptions,
  type T3LaunchProvider,
  type T3LaunchWorkspace,
  type T3ModelSelection,
  type T3Ref,
  type T3RuntimeMode,
  type TaskBranchSource,
  type TaskSummary,
  unmergedEpicBranch,
} from "@repo/contracts";

/**
 * Hand-off actions are on every card on the board. A Done task's is a follow-up, to test or investigate the finished
 * work without reopening it. An epic's orchestrates its tasks, and stays on a finished epic (its card in Done) so its
 * session can be reopened and tasks added to it can be started. A manual task is for a person, so no agent is handed
 * it (the server refuses too); an archived one is off the board.
 */
export function showHandoffActions(
  task: Pick<TaskSummary, "status" | "archivedAt"> & Partial<Pick<TaskSummary, "kind" | "manual">>,
) {
  return task.archivedAt === null && !task.manual;
}

/**
 * The epic's integration branch while a Done task's code is only there (see unmergedEpicBranch), looked up among the
 * board's tasks: a follow-up's prompt points at it and its launch starts a worktree from it.
 */
export function followupEpicBranch(
  task: Pick<TaskSummary, "kind" | "status" | "resolution" | "integrationBranch" | "parent">,
  tasks: readonly Pick<TaskSummary, "id" | "integrationMerge">[] | undefined,
): string | null {
  if (!task.parent) return null;
  const parentId = task.parent.id;
  return unmergedEpicBranch(
    task,
    tasks?.find((t) => t.id === parentId),
  );
}

/**
 * "New T3 Code thread" needs a running T3, a token and a project T3 could know (by id or folder). A task
 * can have several threads (a follow-up for conflicts, a review, …), so linked ones don't hide it. Whether T3 really has the project is only known once the dialog loads its options.
 */
export function canStartT3Thread(
  task: Pick<TaskSummary, "status" | "archivedAt"> & Partial<Pick<TaskSummary, "kind" | "manual">>,
  project: Pick<Project, "t3ProjectId" | "workspaceRoot"> | undefined,
  t3: Pick<T3IntegrationStatus, "detected">,
  settings: HandoffSettings | undefined,
): boolean {
  return showHandoffActions(task) && canStartProjectT3Thread(project, t3, settings);
}

/** The skill a project's planning sessions follow: its own, else the board's, else the built-in one. */
export const planSkillOf = (
  project: Pick<Project, "planSkill">,
  settings: Pick<AppSettings, "planSkill"> | undefined,
): PlanSkillRef => project.planSkill ?? settings?.planSkill ?? { source: "builtin" };

/**
 * A thread about a project as a whole (Suggest epics) needs the same: T3 Code added and on in Settings → Agents → Providers, a
 * running T3, a token, a folder. Either way the user can hide T3 from the menus in settings.
 */
export function canStartProjectT3Thread(
  project: Pick<Project, "t3ProjectId" | "workspaceRoot"> | undefined,
  t3: Pick<T3IntegrationStatus, "detected">,
  settings: HandoffSettings | undefined,
): boolean {
  return (
    t3.detected &&
    settings?.t3TokenSet === true &&
    providerActive(settings, "t3-code") &&
    settings.handoffMenus?.["t3-code"] !== false &&
    !!(project?.t3ProjectId || project?.workspaceRoot)
  );
}

type HandoffSettings = Pick<AppSettings, "t3TokenSet" | "providers"> & Partial<Pick<AppSettings, "handoffMenus">>;

/**
 * The CLIs the menus offer a new session in: the providers added and on that run here, less those the user hid from
 * the menus. Codex and Antigravity are among them: they can't be given a session id, so their sessions link themselves
 * (selfLinkLine).
 */
export const handoffClis = (
  clis: readonly AgentCliStatus[] | undefined,
  settings: (Pick<AppSettings, "providers"> & Partial<Pick<AppSettings, "handoffMenus">>) | undefined,
): AgentHarness[] => {
  const menus: Partial<Record<AgentHarness, boolean>> | undefined = settings?.handoffMenus;
  return (clis ?? [])
    .filter(
      (cli) =>
        cli.available &&
        LAUNCHABLE_HARNESSES.includes(cli.harness) &&
        providerActive(settings, providerOfHarness(cli.harness)) &&
        menus?.[cli.harness] !== false,
    )
    .map((cli) => cli.harness);
};

/** A CLI the hand-off menu offers a session in, and why it can't open there when the machine's checks say so. */
export interface HandoffCli {
  harness: AgentHarness;
  /** Why it can't open (on the machine that holds the task), else null. */
  unavailable: string | null;
}

/**
 * The CLIs the menus offer for a task a machine holds: its session runs there, so whether the CLI is installed here
 * doesn't matter. Each provider added, on and shown in the menus, turned off only when the machine's checks say it
 * can't open (cliSessionAvailability); anything not known for sure leaves it on, for the launch's own check.
 */
export function heldHandoffClis(
  settings: (Pick<AppSettings, "providers"> & Partial<Pick<AppSettings, "handoffMenus">>) | undefined,
  machine: Parameters<typeof cliSessionAvailability>[0] | undefined,
  now: number = Date.now(),
  /**
   * A cloud board's: it has no providers of its own to add, and the machine starts the session by itself, so ssh to it
   * doesn't matter (docs/features/agent-sessions.md#started-by-a-cloud-board).
   */
  { inCloud = false }: { inCloud?: boolean } = {},
): HandoffCli[] {
  const menus: Partial<Record<AgentHarness, boolean>> | undefined = settings?.handoffMenus;
  return LAUNCHABLE_HARNESSES.filter(
    (harness) => (inCloud || providerActive(settings, providerOfHarness(harness))) && menus?.[harness] !== false,
  ).map((harness) => {
    const found = machine ? cliSessionAvailability(machine, harness, now, { detached: inCloud }) : null;
    return { harness, unavailable: found?.state === "unavailable" ? found.reason : null };
  });
}

/**
 * Whether a failed launch may be retried with the same commandId. Keep it whenever T3 may already have
 * accepted the launch, since T3 replays an accepted command instead of starting a second thread: an
 * unreachable/timeout error, a result the board couldn't read (`protocol-after-send`), or an error with no
 * details at all (the board's own response was lost). The dialog also keeps it for non-ApiError failures such
 * as a fetch TypeError, which mean the response never arrived. A command T3 rejected stays rejected under that id,
 * so any other tagged error needs a fresh one.
 */
export function keepsCommandId(details: unknown): boolean {
  if (details == null) return true;
  const tag = (details as { t3?: unknown }).t3;
  return tag === "unreachable" || tag === "protocol-after-send";
}

// ── Models ───────────────────────────────────────────────────────────────

export interface PickerModel {
  provider: T3LaunchProvider;
  model: T3LaunchModel;
}

export function findModel(
  options: Pick<T3LaunchOptions, "providers">,
  selection: Pick<T3ModelSelection, "instanceId" | "model"> | null,
): PickerModel | null {
  if (!selection) return null;
  const provider = options.providers.find((p) => p.instanceId === selection.instanceId);
  const model = provider?.models.find((m) => m.slug === selection.model);
  return provider && model ? { provider, model } : null;
}

/** The value an option starts with: the descriptor's current value, else its default option. */
export function defaultOptionValue(descriptor: T3LaunchModel["options"][number]): string | boolean | null {
  if (descriptor.type === "boolean") return descriptor.currentValue;
  return descriptor.currentValue ?? descriptor.options.find((o) => o.isDefault)?.id ?? null;
}

/** The effective value of a model option in a selection, falling back to its default. */
export function optionValue(
  selection: T3ModelSelection,
  descriptor: T3LaunchModel["options"][number],
): string | boolean | null {
  return selection.options.find((o) => o.id === descriptor.id)?.value ?? defaultOptionValue(descriptor);
}

/** Selects a model, keeping option values the new model also supports. */
export function selectModel(previous: T3ModelSelection | null, entry: PickerModel): T3ModelSelection {
  const options = entry.model.options.flatMap((descriptor) => {
    const kept = previous?.options.find((o) => o.id === descriptor.id);
    const valid =
      kept &&
      (descriptor.type === "boolean"
        ? typeof kept.value === "boolean"
        : descriptor.options.some((o) => o.id === kept.value));
    return valid ? [kept] : [];
  });
  return { instanceId: entry.provider.instanceId, model: entry.model.slug, options };
}

export function setOption(selection: T3ModelSelection, id: string, value: string | boolean): T3ModelSelection {
  return { ...selection, options: [...selection.options.filter((o) => o.id !== id), { id, value }] };
}

/** T3's effort control is the model's first select option; fast mode is a boolean named fastMode. */
export function modelTraits(model: T3LaunchModel | undefined) {
  const select = model?.options.find((o) => o.type === "select") ?? null;
  const fastMode = model?.options.find((o) => o.type === "boolean" && o.id === "fastMode") ?? null;
  return { effort: select?.type === "select" ? select : null, fastMode };
}

/**
 * The model a launch starts on: the task's suggested tier's model when working and it resolved, else T3's
 * default. Planning ignores the suggestion; the tier is about implementing.
 */
export function launchModelSelection(
  options: Pick<T3LaunchOptions, "suggestion" | "defaults">,
  planWithMe: boolean,
): T3ModelSelection | null {
  if (!planWithMe && options.suggestion?.modelSelection) return options.suggestion.modelSelection;
  return options.defaults.modelSelection;
}

const sameSelection = (a: T3ModelSelection | null, b: T3ModelSelection | null) =>
  JSON.stringify(a) === JSON.stringify(b);

/**
 * The selection after toggling "Plan with me": swapped to the new mode's model, unless the user already picked
 * a model by hand, which is kept.
 */
export function selectionAfterPlanToggle(
  options: Pick<T3LaunchOptions, "suggestion" | "defaults">,
  current: T3ModelSelection | null,
  nextPlanWithMe: boolean,
): T3ModelSelection | null {
  if (!sameSelection(current, launchModelSelection(options, !nextPlanWithMe))) return current;
  return launchModelSelection(options, nextPlanWithMe);
}

/**
 * How a model tier's T3 model is named in prompts and settings, e.g. "Claude Sonnet 5.5, High, fast". Only
 * options set explicitly are named; the model's defaults go unsaid.
 */
export function selectionLabel(catalog: Pick<T3LaunchOptions, "providers">, selection: T3ModelSelection): string {
  const found = findModel(catalog, selection);
  if (!found) return selection.model;
  const { effort, fastMode } = modelTraits(found.model);
  const parts = [found.model.name];
  const effortId = effort ? selection.options.find((o) => o.id === effort.id)?.value : undefined;
  const effortLabel = effort?.options.find((o) => o.id === effortId)?.label;
  if (effortLabel) parts.push(effortLabel);
  if (fastMode && selection.options.some((o) => o.id === fastMode.id && o.value === true)) parts.push("fast");
  return parts.join(", ");
}

// ── Workspace and refs ───────────────────────────────────────────────────

export type WorkspaceMode = "current" | "new_worktree" | "previous";

export interface WorkspaceChoice {
  mode: WorkspaceMode;
  /** Selected ref name; null means the default for the mode. */
  ref: string | null;
}

const samePath = (a: string, b: string) =>
  a
    .replace(/[\\/]+$/, "")
    .replaceAll("\\", "/")
    .toLowerCase() ===
  b
    .replace(/[\\/]+$/, "")
    .replaceAll("\\", "/")
    .toLowerCase();

/** A ref checked out in a worktree other than the project folder. */
export function refWorktree(ref: T3Ref, workspaceRoot: string): string | null {
  return ref.worktreePath && !samePath(ref.worktreePath, workspaceRoot) ? ref.worktreePath : null;
}

/** T3's badge order: current, then worktree, then remote, then default. */
export function refBadge(ref: T3Ref, workspaceRoot: string): "current" | "worktree" | "remote" | "default" | null {
  if (ref.current) return "current";
  if (refWorktree(ref, workspaceRoot)) return "worktree";
  if (ref.isRemote) return "remote";
  if (ref.isDefault) return "default";
  return null;
}

/**
 * Under Current checkout only refs that need no checkout can be picked: the current branch, or a branch
 * with its own worktree (which runs there). Switching the project folder's branch is deliberately not done.
 */
export function refDisabledReason(ref: T3Ref, mode: WorkspaceMode, workspaceRoot: string): string | null {
  if (mode !== "current" || ref.current || refWorktree(ref, workspaceRoot)) return null;
  return "Switching branches in the current checkout isn't supported. Use New worktree to branch from it.";
}

/**
 * The workspace the dialog opens with. A task of an integration epic starts in a new worktree from its epic's branch
 * (origin's copy when T3 lists it), since its pull request goes there; anything else follows T3's settings.
 */
export function initialWorkspaceChoice(
  options: Pick<T3LaunchOptions, "isRepo" | "defaults"> & Partial<Pick<T3LaunchOptions, "refs">>,
  integrationBranch: string | null = null,
): WorkspaceChoice {
  if (options.isRepo && integrationBranch) {
    const refs = options.refs ?? [];
    const ref =
      refs.find((r) => r.isRemote && r.name === `origin/${integrationBranch}`) ??
      refs.find((r) => !r.isRemote && r.name === integrationBranch);
    if (ref) return { mode: "new_worktree", ref: ref.name };
  }
  return { mode: options.isRepo && options.defaults.envMode === "worktree" ? "new_worktree" : "current", ref: null };
}

/**
 * Where a custom hand-off's dialog starts: the project's checkout, a new worktree (from the epic's branch for an
 * integration epic's task), or the task's own worktree. Null leaves the dialog's usual choice: a folder that isn't a
 * repository, or a task with no worktree yet. `options` carry the task's worktrees on their refs (withTaskRefs).
 */
export function presetWorkspaceChoice(
  options: Pick<T3LaunchOptions, "isRepo" | "defaults" | "refs" | "workspaceRoot" | "taskBranches">,
  workspace: CustomHandoffWorkspace,
  integrationBranch: string | null = null,
): WorkspaceChoice | null {
  if (!options.isRepo) return null;
  if (workspace === "current") return { mode: "current", ref: null };
  if (workspace === "new_worktree") {
    const initial = initialWorkspaceChoice(options, integrationBranch);
    return initial.mode === "new_worktree" ? initial : { mode: "new_worktree", ref: null };
  }
  // The first of the task's branches that runs in a worktree of its own, in picker order (open PRs first).
  for (const branch of options.taskBranches ?? []) {
    const ref = options.refs.find((r) => !r.isRemote && r.name === branch.name);
    if (ref && refWorktree(ref, options.workspaceRoot)) return { mode: "current", ref: ref.name };
  }
  return null;
}

/** What the launch dialog's pickers hold: the model, the access and where the thread starts. */
export interface Picks {
  selection: T3ModelSelection | null;
  runtimeMode: T3RuntimeMode;
  choice: WorkspaceChoice;
}

/**
 * The pickers' first values, made from the options once they are known: the mode's model, T3's access default for
 * that provider, and the workspace the subject starts in.
 */
export function initialPicks(
  options: T3LaunchOptions,
  subject: {
    checkout?: boolean;
    integrationBranch?: string | null;
    fixBranch?: string | null;
    /** A custom hand-off's workspace, which the dialog opens on. */
    workspace?: CustomHandoffWorkspace | null;
  },
  planWithMe: boolean,
): Picks {
  const selection = launchModelSelection(options, planWithMe);
  const runtimeMode = clampRuntimeMode(
    options.defaults.runtimeMode,
    options.providers.find((p) => p.instanceId === selection?.instanceId),
  );
  if (subject.checkout) return { selection, runtimeMode, choice: { mode: "current", ref: null } };
  const preset = subject.workspace
    ? presetWorkspaceChoice(options, subject.workspace, subject.integrationBranch ?? null)
    : null;
  if (preset) return { selection, runtimeMode, choice: preset };
  const initial = initialWorkspaceChoice(options, subject.integrationBranch ?? null);
  // A fix never starts in the user's own checkout, even when T3 lists no ref for the PR's branch.
  const choice: WorkspaceChoice =
    subject.fixBranch && options.isRepo && initial.mode !== "new_worktree"
      ? { mode: "new_worktree", ref: null }
      : initial;
  return { selection, runtimeMode, choice };
}

/** The dialog's pickers with what they were last made from, and whether the user has picked anything since. */
export interface PickState {
  picks: Picks | null;
  seededFrom: T3LaunchOptions | undefined;
  touched: boolean;
}

export const emptyPickState: PickState = { picks: null, seededFrom: undefined, touched: false };

/**
 * Makes the pickers from the options once they are there, and again when a refresh brings different ones, but only
 * until the user has picked something: after that a refresh never moves a choice. The same state back when there is
 * nothing to do, so the caller can tell.
 */
export function syncPicks(
  state: PickState,
  options: T3LaunchOptions | undefined,
  subject: Parameters<typeof initialPicks>[1],
  planWithMe: boolean,
): PickState {
  if (!options) return state;
  if (state.picks && (options === state.seededFrom || state.touched)) return state;
  return { ...state, picks: initialPicks(options, subject, planWithMe), seededFrom: options };
}

/** A pick by the user: the pickers change, and a refresh of the options stops moving them. */
export function pickBy(state: PickState, change: (picks: Picks) => Picks): PickState {
  return state.picks ? { ...state, picks: change(state.picks), touched: true } : state;
}

export function selectedRef(options: Pick<T3LaunchOptions, "refs">, choice: WorkspaceChoice): T3Ref | undefined {
  if (choice.ref) return options.refs.find((r) => r.name === choice.ref);
  return choice.mode === "new_worktree" ? defaultBaseRef(options.refs) : options.refs.find((r) => r.current);
}

/** What the launch request sends for a workspace choice. Null when the choice can't be launched. */
export function toLaunchWorkspace(
  options: Pick<T3LaunchOptions, "refs" | "previousWorktree" | "workspaceRoot" | "defaults">,
  choice: WorkspaceChoice,
): T3LaunchWorkspace | null {
  if (choice.mode === "previous") {
    const previous = options.previousWorktree;
    return previous
      ? { mode: "existing_worktree", worktreePath: previous.worktreePath, branch: previous.branch }
      : null;
  }
  const ref = selectedRef(options, choice);
  if (choice.mode === "new_worktree") {
    if (!ref) return null;
    // A remote ref already names the origin commit; "start from origin" only applies to local branches.
    return {
      mode: "new_worktree",
      baseRef: ref.name,
      startFromOrigin: options.defaults.startFromOrigin && !ref.isRemote,
    };
  }
  const worktree = ref ? refWorktree(ref, options.workspaceRoot) : null;
  if (worktree) return { mode: "existing_worktree", worktreePath: worktree, branch: ref!.name };
  if (ref && refDisabledReason(ref, "current", options.workspaceRoot)) return null;
  return { mode: "current" };
}

export const WORKSPACE_LABELS: Record<WorkspaceMode, string> = {
  current: "Current checkout",
  new_worktree: "New worktree",
  previous: "Previous worktree",
};

/**
 * The workspace trigger label; picking a ref with its own worktree under Current checkout runs there: "Task worktree"
 * when it is one of the task's branches.
 */
export function workspaceLabel(
  options: Pick<T3LaunchOptions, "refs" | "workspaceRoot" | "taskBranches">,
  choice: WorkspaceChoice,
): string {
  if (choice.mode === "current") {
    const ref = selectedRef(options, choice);
    if (ref && refWorktree(ref, options.workspaceRoot)) {
      return options.taskBranches?.some((b) => b.name === ref.name) ? "Task worktree" : "Current worktree";
    }
  }
  return WORKSPACE_LABELS[choice.mode];
}

/** The ref trigger label: "From <ref>" for a new worktree (origin/ when starting from origin). */
export function refLabel(
  options: Pick<T3LaunchOptions, "refs" | "previousWorktree" | "defaults">,
  choice: WorkspaceChoice,
): string {
  if (choice.mode === "previous") return options.previousWorktree?.branch ?? "detached";
  const ref = selectedRef(options, choice);
  if (!ref) return "No branch";
  if (choice.mode !== "new_worktree") return ref.name;
  return `From ${options.defaults.startFromOrigin && !ref.isRemote ? `origin/${ref.name}` : ref.name}`;
}

// ── The task's own branches ──────────────────────────────────────────────

/** A row of a branch picker: what picking it selects (`value`), how it shows, and why it can't be picked. */
export interface BranchRow {
  value: string;
  name: string;
  badge: string | null;
  disabledReason: string | null;
}

/** A row of the pinned "This task" group: also where the board found the branch. */
export interface PinnedBranchRow extends BranchRow {
  sources: readonly TaskBranchSource[];
  inactive: boolean;
}

/**
 * The options with the task's worktrees on their refs: T3 lists only the first 100 refs, and may not know a worktree
 * the board does, so a task branch checked out in a worktree is added or given its folder. Then picking it runs the
 * thread there whatever T3 reported. The same object back when there is nothing to add, so the dialog's picks stay.
 */
export function withTaskRefs(options: T3LaunchOptions): T3LaunchOptions {
  const inWorktrees = (options.taskBranches ?? []).filter((b) => b.worktreePath);
  if (inWorktrees.length === 0) return options;
  let changed = false;
  const refs = options.refs.map((ref) => {
    const branch = ref.isRemote || ref.worktreePath ? undefined : inWorktrees.find((b) => b.name === ref.name);
    if (!branch) return ref;
    changed = true;
    return { ...ref, worktreePath: branch.worktreePath };
  });
  for (const branch of inWorktrees) {
    if (refs.some((r) => !r.isRemote && r.name === branch.name)) continue;
    changed = true;
    refs.push({
      name: branch.name,
      isRemote: false,
      current: false,
      isDefault: false,
      worktreePath: branch.worktreePath,
    });
  }
  return changed ? { ...options, refs } : options;
}

/** The ref a task branch picks: its local branch, else origin's copy. */
const taskRef = (refs: readonly T3Ref[], name: string): T3Ref | undefined =>
  refs.find((r) => !r.isRemote && r.name === name) ?? refs.find((r) => r.isRemote && r.name === `origin/${name}`);

/**
 * The pinned rows of the T3 dialog's picker. A branch with its own worktree can always be picked (it runs there); one
 * without follows the ref rules, so under Current checkout it is disabled. A branch T3 doesn't list is left out.
 */
export function pinnedRefRows(
  options: Pick<T3LaunchOptions, "refs" | "workspaceRoot" | "taskBranches">,
  choice: WorkspaceChoice,
): PinnedBranchRow[] {
  return (options.taskBranches ?? []).flatMap((branch) => {
    const ref = taskRef(options.refs, branch.name);
    if (!ref) return [];
    const worktree = refWorktree(ref, options.workspaceRoot);
    return [
      {
        value: ref.name,
        name: branch.name,
        badge: refBadge(ref, options.workspaceRoot),
        disabledReason: worktree ? null : refDisabledReason(ref, choice.mode, options.workspaceRoot),
        sources: branch.sources,
        inactive: branch.inactive,
      },
    ];
  });
}

/** Every ref, as rows of the T3 dialog's picker. */
export const refRows = (
  options: Pick<T3LaunchOptions, "refs" | "workspaceRoot">,
  choice: WorkspaceChoice,
): BranchRow[] =>
  options.refs.map((ref) => ({
    value: ref.name,
    name: ref.name,
    badge: refBadge(ref, options.workspaceRoot),
    disabledReason: refDisabledReason(ref, choice.mode, options.workspaceRoot),
  }));

/**
 * Picking a pinned branch: one with its own worktree runs the thread in it (Current checkout on that ref, whatever the
 * workspace was); one without is picked like any ref. To branch a new worktree from a task's worktree branch, pick it
 * in the full list.
 */
export function pickPinnedRef(
  options: Pick<T3LaunchOptions, "refs" | "workspaceRoot">,
  choice: WorkspaceChoice,
  value: string,
): WorkspaceChoice {
  const ref = options.refs.find((r) => r.name === value);
  if (ref && refWorktree(ref, options.workspaceRoot)) return { mode: "current", ref: value };
  return { mode: choice.mode === "previous" ? "new_worktree" : choice.mode, ref: value };
}
