import { z } from "zod";
import { ApprovingVersion } from "../access/approvals.ts";
import { RunOn } from "../fleet/runOn.ts";
import { LaunchAttachmentIds } from "../attachments.ts";
import { TaskBranch } from "../taskBranches.ts";

// Shapes for starting a T3 Code thread from a task. They are our own normalized subsets of T3's
// server config (providers, models, settings) and VCS refs, not T3's wire types.

export const T3RuntimeMode = z.enum(["approval-required", "auto-accept-edits", "auto", "full-access"]);
export type T3RuntimeMode = z.infer<typeof T3RuntimeMode>;

export const T3_RUNTIME_MODES: ReadonlyArray<{ value: T3RuntimeMode; label: string; description: string }> = [
  { value: "approval-required", label: "Supervised", description: "Ask before commands and file changes." },
  {
    value: "auto-accept-edits",
    label: "Auto-accept edits",
    description: "Auto-approve edits, ask before other actions.",
  },
  { value: "auto", label: "Auto", description: "Supported providers approve routine actions; others still ask." },
  { value: "full-access", label: "Full access", description: "Allow commands and edits without prompts." },
];

export const T3ModelOptionDescriptor = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("select"),
    id: z.string(),
    label: z.string(),
    options: z.array(z.object({ id: z.string(), label: z.string(), isDefault: z.boolean() })),
    currentValue: z.string().nullable(),
  }),
  z.object({ type: z.literal("boolean"), id: z.string(), label: z.string(), currentValue: z.boolean().nullable() }),
]);
export type T3ModelOptionDescriptor = z.infer<typeof T3ModelOptionDescriptor>;

export const T3LaunchModel = z.object({
  slug: z.string(),
  name: z.string(),
  /** T3 shows a "NEW" badge when this is "new". */
  badge: z.string().nullable(),
  isLegacy: z.boolean(),
  isDefault: z.boolean(),
  options: z.array(T3ModelOptionDescriptor),
});
export type T3LaunchModel = z.infer<typeof T3LaunchModel>;

export const T3LaunchProvider = z.object({
  instanceId: z.string(),
  driver: z.string(),
  displayName: z.string(),
  /** Enabled, available and status "ready": only these models can be picked. */
  ready: z.boolean(),
  message: z.string().nullable(),
  /** Empty means every runtime mode is supported. */
  supportedRuntimeModes: z.array(T3RuntimeMode),
  models: z.array(T3LaunchModel),
});
export type T3LaunchProvider = z.infer<typeof T3LaunchProvider>;

export const T3ModelSelection = z.object({
  instanceId: z.string().min(1),
  model: z.string().min(1),
  options: z.array(z.object({ id: z.string(), value: z.union([z.string(), z.boolean()]) })),
});
export type T3ModelSelection = z.infer<typeof T3ModelSelection>;

/** A T3 Code model as a setting keeps it: the label is captured when picked, so it reads without asking T3. */
export const T3ModelBinding = z.object({ selection: T3ModelSelection, label: z.string() });
export type T3ModelBinding = z.infer<typeof T3ModelBinding>;

/**
 * The model the task runs on (resolveOperationChoice("launch"): an automation's choice, the board's setting, a custom
 * model one of its labels picks, else its suggested tier) as it applies to this launch. `modelSelection` is that model's T3 model when it can be used now; otherwise `unavailable`
 * says why and the dialog stays on T3's default.
 */
export const T3LaunchSuggestion = z.object({
  // ModelTier's values, inlined: modelTiers.ts imports this file. Null when a label picked a custom model.
  tier: z.enum(["light", "standard", "deep"]).nullable(),
  /** The tier's or the custom model's name. */
  name: z.string(),
  /**
   * What picked it: an automation's choice, the board's setting (or the operation's default), a task label, or the
   * task's suggested tier. RunModelSource's values, inlined like `tier`.
   */
  source: z.enum(["task", "project", "automation", "board", "default", "label", "tier", "fallback"]),
  /** The task label that picked it, when `source` is "label". */
  label: z.string().nullable(),
  /** The planner's reason for the tier, when the tier picked it. */
  reason: z.string().nullable(),
  modelSelection: T3ModelSelection.nullable(),
  unavailable: z.string().nullable(),
});
export type T3LaunchSuggestion = z.infer<typeof T3LaunchSuggestion>;

/** Providers and favorites alone, for choosing a tier's model in settings. */
export const T3ModelCatalog = z.object({
  providers: z.array(T3LaunchProvider),
  favorites: z.array(z.object({ instanceId: z.string(), model: z.string() })),
});
export type T3ModelCatalog = z.infer<typeof T3ModelCatalog>;

export const T3Ref = z.object({
  name: z.string(),
  isRemote: z.boolean(),
  current: z.boolean(),
  isDefault: z.boolean(),
  worktreePath: z.string().nullable(),
});
export type T3Ref = z.infer<typeof T3Ref>;

export const T3EnvMode = z.enum(["local", "worktree"]);
export type T3EnvMode = z.infer<typeof T3EnvMode>;

export const T3LaunchOptions = z.object({
  t3ProjectId: z.string(),
  workspaceRoot: z.string(),
  providers: z.array(T3LaunchProvider),
  favorites: z.array(z.object({ instanceId: z.string(), model: z.string() })),
  /** False when the project folder isn't a git repository: only the current checkout is possible. */
  isRepo: z.boolean(),
  refs: z.array(T3Ref),
  /** The most recently used worktree of another thread in this project. */
  previousWorktree: z.object({ worktreePath: z.string(), branch: z.string().nullable() }).nullable(),
  /** Null when the task has no suggested model. Applies to work launches; planning keeps the default. */
  suggestion: T3LaunchSuggestion.nullable(),
  /** The task's own branches, pinned at the top of the branch picker. Absent for a launch with no task. */
  taskBranches: z.array(TaskBranch).optional(),
  defaults: z.object({
    /** T3's own new-thread default, ignoring the task's suggestion. */
    modelSelection: T3ModelSelection.nullable(),
    runtimeMode: T3RuntimeMode,
    envMode: T3EnvMode,
    startFromOrigin: z.boolean(),
  }),
});
export type T3LaunchOptions = z.infer<typeof T3LaunchOptions>;

/** Where the new thread runs. Switching branches in the current checkout is deliberately not offered. */
export const T3LaunchWorkspace = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("current") }),
  z.object({ mode: z.literal("new_worktree"), baseRef: z.string().min(1), startFromOrigin: z.boolean() }),
  z.object({
    mode: z.literal("existing_worktree"),
    worktreePath: z.string().min(1),
    branch: z.string().nullable(),
  }),
]);
export type T3LaunchWorkspace = z.infer<typeof T3LaunchWorkspace>;

export const StartT3ThreadInput = z.object({
  /** T3 de-duplicates launches by it: reusing it after a lost response returns the same thread. */
  commandId: z.uuid().optional(),
  /**
   * The new thread's id, generated with `commandId` and kept or reset with it. T3 needs one at launch for uploaded
   * images; a retry with the same pair returns the same thread.
   */
  threadId: z.uuid().optional(),
  prompt: z.string().trim().min(1),
  /** The thread's title in T3 Code instead of the task's number and title: a custom hand-off's, which names it. */
  title: z.string().trim().min(1).max(300).optional(),
  /** Images pasted into the dialog: uploaded to T3 Code and sent with the first message. */
  attachmentIds: LaunchAttachmentIds.optional(),
  modelSelection: T3ModelSelection,
  runtimeMode: T3RuntimeMode,
  workspace: T3LaunchWorkspace,
  /**
   * Set by the card's plain launch dialog, to ask questions about the task: on a task in Review or Done the thread is
   * saved as a follow-up, which the board never messages. Not set for a PR fix, which does work on the task.
   */
  followUp: z.boolean().optional(),
  /**
   * A session that writes code on a started task, run on another machine than the one with its code: the task moves
   * there first. A machine's id, or `here`; absent or where the code is, it runs where it is.
   */
  moveTo: RunOn.optional(),
  approving: ApprovingVersion.optional(),
});
export type StartT3ThreadInput = z.infer<typeof StartT3ThreadInput>;

/** The runtime modes a provider offers; a provider that lists none offers them all. */
export function runtimeModesFor(provider: Pick<T3LaunchProvider, "supportedRuntimeModes"> | undefined) {
  const supported = provider?.supportedRuntimeModes ?? [];
  return supported.length === 0 ? T3_RUNTIME_MODES : T3_RUNTIME_MODES.filter((m) => supported.includes(m.value));
}

/** Keeps the mode when the provider supports it, else its most permissive supported mode. */
export function clampRuntimeMode(mode: T3RuntimeMode, provider: T3LaunchProvider | undefined): T3RuntimeMode {
  const modes = runtimeModesFor(provider);
  return modes.some((m) => m.value === mode) ? mode : (modes.at(-1)?.value ?? mode);
}

/** The base for a new worktree when none is picked: the default branch (origin/HEAD), else the current one. */
export function defaultBaseRef(refs: ReadonlyArray<T3Ref>): T3Ref | undefined {
  return refs.find((r) => r.isDefault && !r.isRemote) ?? refs.find((r) => r.isDefault) ?? refs.find((r) => r.current);
}
