import { z } from "zod";
import { ApprovingVersion } from "./approvals.ts";
import { RunOn } from "./runOn.ts";
import { AgentHarness, AGENT_HARNESSES } from "./agentSessions.ts";
import { LaunchAttachmentIds } from "./attachments.ts";
import { BRAND } from "./brand.ts";
import { McpServerName } from "./connectors.ts";
import { assertNever } from "./exhaustive.ts";
import { cliEffortFor, CliEffort } from "./modelTiers.ts";
import { TaskBranch } from "./taskBranches.ts";

// Starting a new Claude Code, Codex, Copilot CLI or Antigravity session on a task from the board: the CLI opens in a
// terminal with the hand-off prompt, in a new worktree or the project's checkout. See docs/features/agent-sessions.md.

/**
 * A model as `--model` takes it: an alias ("opus"), an id ("claude-opus-5-5[1m]") or a provider's slug. It goes on a
 * command line, so only characters no shell reads anything into.
 */
export const CliModel = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[\w.:@/[\]-]+$/, "letters, digits and . : @ / [ ] - only");

/**
 * How much a new session may do without asking: `default` passes no flag, so the CLI follows its user's own settings;
 * `bypass` skips every approval prompt (each CLI's own "dangerously" flag). One meaning on every CLI, so no provider is
 * left out (ADR 0022).
 */
export const SessionPermissions = z.enum(["default", "bypass"]);
export type SessionPermissions = z.infer<typeof SessionPermissions>;

export const SESSION_PERMISSION_MODES: ReadonlyArray<{
  value: SessionPermissions;
  label: string;
  description: string;
}> = [
  { value: "default", label: "Your CLI's settings", description: "Ask as the CLI is set up to: no flag is passed." },
  { value: "bypass", label: "Bypass", description: "Run every command and edit without asking." },
];

/**
 * The flags that skip a CLI's approval prompts. Antigravity's flag rather than `--settings` with JSON: quotes don't
 * survive Command Prompt and the machine's tmux script.
 */
export function bypassFlags(harness: AgentHarness): string[] {
  switch (harness) {
    case "claude-code":
      return ["--dangerously-skip-permissions"];
    case "codex":
      return ["--dangerously-bypass-approvals-and-sandbox"];
    case "copilot-cli":
      return ["--allow-all-tools"];
    case "antigravity":
      return ["--dangerously-skip-permissions"];
    default:
      return assertNever(harness, "harness");
  }
}

/** Whether the board can start a harness's CLI here: the configured path, else the CLI on PATH. */
export const AgentCliStatus = z.object({
  harness: AgentHarness,
  available: z.boolean(),
  /** The executable found, when it was. */
  path: z.string().nullable(),
  /**
   * Why it can't start, when that is more than "not installed here": for a task a machine holds, what the machine's
   * checks found (cliSessionAvailability). Absent from older servers.
   */
  reason: z.string().nullable().optional(),
});
export type AgentCliStatus = z.infer<typeof AgentCliStatus>;

/** `GET /api/agent-clis`: one entry per harness. */
export const AgentClis = z.array(AgentCliStatus);
export type AgentClis = z.infer<typeof AgentClis>;

/**
 * Where a new session runs: a new worktree branched from `baseRef`, a new worktree on a pull request's own `branch`
 * (origin's copy; the session pushes back to it), an existing worktree of the project that has `branch` checked out
 * (a task's own, from its branches), or the project's own checkout.
 */
export const SessionWorkspace = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("current") }),
  z.object({ mode: z.literal("new_worktree"), baseRef: z.string().trim().min(1) }),
  z.object({ mode: z.literal("pr_branch"), branch: z.string().trim().min(1) }),
  z.object({
    mode: z.literal("existing_worktree"),
    worktreePath: z.string().trim().min(1),
    branch: z.string().trim().min(1),
  }),
]);
export type SessionWorkspace = z.infer<typeof SessionWorkspace>;

/** `GET /api/tasks/:id/session-launch-options`: what the launch dialog offers for a task. */
export const SessionLaunchOptions = z.object({
  clis: AgentClis,
  /** The project's folder, where "This checkout" runs. Null when the project has none. */
  workspaceRoot: z.string().nullable(),
  /** False when the folder isn't a git repository: only the checkout itself is possible. */
  isRepo: z.boolean(),
  /** Branches a worktree can start from: local ones, then origin's. */
  branches: z.array(z.string()),
  /** The default branch, or the current one when there is no telling. */
  defaultBaseRef: z.string().nullable(),
  /** The task's own branches, pinned at the top of the branch picker. Absent from older servers. */
  taskBranches: z.array(TaskBranch).optional(),
  /**
   * Each harness's model for the model new sessions on the task start on (resolveOperationChoice("launch"): the
   * board's setting, else a custom model one of its labels picks, else its suggested tier), from Settings; null when none is set.
   */
  models: z.record(AgentHarness, CliModel.nullable()),
  /** Each harness's effort for the same model, from Settings; null when none is set. Absent from older servers. */
  efforts: z.record(AgentHarness, CliEffort.nullable()).optional(),
  /** The task's suggested tier, if any. */
  tier: z.enum(["light", "standard", "deep"]).nullable(),
  /** The model the task runs on and what picked it, to say where `models` came from; null when nothing does. */
  model: z
    .object({
      /** The tier's or the custom model's name. */
      name: z.string(),
      source: z.enum(["label", "tier"]),
      /** The task label that picked it. */
      label: z.string().nullable(),
    })
    .nullable(),
  /** Whether sessions open in a Windows Terminal window named after the task (and can be brought back). */
  namedWindow: z.boolean(),
  /**
   * The connected machine holding the task, where its session runs: opened over ssh in tmux there, in a new worktree
   * or that machine's checkout. Absent for a task the board holds, and from older servers.
   */
  machine: z.object({ name: z.string() }).nullish(),
});
export type SessionLaunchOptions = z.infer<typeof SessionLaunchOptions>;

/**
 * Where a new session starts: a new worktree from a branch, a task's existing worktree, or the project's checkout. The
 * launch dialog's choice, and the one an agent's start_task_thread makes without it.
 */
export type SessionWhere =
  | { mode: "new_worktree"; baseRef: string | null }
  | { mode: "existing_worktree"; worktreePath: string; branch: string }
  | { mode: "current" };

/**
 * A new worktree when the folder is a repository, else the checkout itself. The worktree starts from the task's
 * integration branch when its epic has one (origin's copy first, as the T3 dialog does), else the default branch.
 */
export function initialWhere(
  options: Pick<SessionLaunchOptions, "isRepo" | "defaultBaseRef"> & Partial<Pick<SessionLaunchOptions, "branches">>,
  integrationBranch: string | null = null,
): SessionWhere {
  if (!options.isRepo) return { mode: "current" };
  const branches = options.branches ?? [];
  const epicRef = integrationBranch
    ? (branches.find((b) => b === `origin/${integrationBranch}`) ?? branches.find((b) => b === integrationBranch))
    : undefined;
  return { mode: "new_worktree", baseRef: epicRef ?? options.defaultBaseRef };
}

/** The workspace to send, or null while a worktree has no branch to start from. */
export function toSessionWorkspace(where: SessionWhere): SessionWorkspace | null {
  if (where.mode === "current") return { mode: "current" };
  if (where.mode === "existing_worktree") return where;
  return where.baseRef ? { mode: "new_worktree", baseRef: where.baseRef } : null;
}

/**
 * The model a launch starts on: the suggested tier's model for this CLI when working; planning keeps the CLI's
 * default, as the tier is about implementing (the same rule as the T3 dialog). "" is the CLI's default.
 */
export function initialModel(
  options: Pick<SessionLaunchOptions, "models">,
  harness: AgentHarness,
  plan: boolean,
): string {
  return plan ? "" : (options.models[harness] ?? "");
}

/**
 * The effort a launch starts with: the one set for the task's model, as the model is. Planning keeps the CLI's default
 * model, so it keeps the default effort too.
 */
export function initialEffort(
  options: { efforts?: Partial<Record<AgentHarness, CliEffort | null>> | undefined },
  harness: AgentHarness,
  plan: boolean,
): CliEffort | null {
  return plan ? null : (options.efforts?.[harness] ?? null);
}

export const StartSessionInput = z.object({
  harness: AgentHarness,
  /**
   * Picks the session's label: "Planning #N", "Implementing #N", "Fixing the PR of #N", "Follow-up on #N" (a finished
   * task) or, for an epic, "Orchestrating #N".
   */
  mode: z.enum(["work", "plan", "orchestrate", "followup", "fix"]),
  prompt: z.string().trim().min(1).max(100_000),
  /** Images pasted into the dialog: claimed onto the task, and their paths added to the prompt. */
  attachmentIds: LaunchAttachmentIds.optional(),
  /** Null runs the CLI's own default. */
  model: CliModel.nullable(),
  /** `--effort`, `--reasoning-effort` or Codex's `model_reasoning_effort`; null or absent runs the CLI's own default. */
  effort: CliEffort.nullable().optional(),
  workspace: SessionWorkspace,
  /** Absent runs the CLI on its user's own settings, as before this was asked. */
  permissions: SessionPermissions.optional(),
  /** Names the session instead of the mode's label: a custom hand-off's name, e.g. "Sandbox check on #164". */
  label: z.string().trim().min(1).max(120).optional(),
  /**
   * A session that writes code on a started task, run on another machine than the one with its code: the task moves
   * there first (#234). A machine's id, or `here`; absent or where the code is, it runs where it is.
   */
  moveTo: RunOn.optional(),
  /**
   * On a cloud board, the task's `gate.version` the owner was shown: starting the session approves it, unless the
   * task has changed since (docs/features/cortex.md#approval).
   */
  approving: ApprovingVersion.optional(),
  /**
   * What the CLI here calls the board's MCP server (userMcpName), for the short prompt used when the prompt doesn't fit
   * on the command line. A session on a machine has the board's own server, under RUN_MCP_NAME, and ignores it.
   */
  mcpName: McpServerName.optional(),
});
export type StartSessionInput = z.infer<typeof StartSessionInput>;

/**
 * What starting a session did. When the terminal won't start, `launched` is false and `command` is what to run by
 * hand. `shortPrompt` is set when the prompt couldn't go on the command line as written (too long, or characters the
 * shell can't be given safely): the CLI got a short pointer to the task instead, and the web app copies the full
 * prompt to the clipboard.
 */
export const StartSessionResult = z.object({
  launched: z.boolean(),
  command: z.string(),
  error: z.string().nullable(),
  /** The folder the session runs in: the new worktree, or the checkout. */
  cwd: z.string(),
  /** The new worktree's branch, when one was made. */
  branch: z.string().nullable(),
  shortPrompt: z.string().nullable(),
  /** Why the short prompt was used. */
  shortReason: z.string().nullable(),
  /**
   * The session link the board made: always for a CLI that takes a session id; null for one that picks its own (Codex),
   * whose session links itself once it runs.
   */
  linkId: z.string().nullable(),
  /**
   * A session a connected machine started by itself, for a cloud board (`command` then attaches to it there). Absent
   * for one opened in a terminal of the board's.
   */
  detached: z.object({ machine: z.string(), tmux: z.string() }).nullish(),
});
export type StartSessionResult = z.infer<typeof StartSessionResult>;

/** What to run on a machine to see a session it runs in tmux: no `=` before the name, which zsh would expand. */
export const tmuxAttachCommand = (tmux: string): string => `tmux attach -t ${tmux}`;

/** The Windows Terminal window a task's board-started sessions open in, e.g. `aboard-115`. */
export const taskWindowName = (taskNumber: number | string): string =>
  `${BRAND.id.replace(/[^\w-]+/g, "-")}-${taskNumber}`;

/**
 * A window name the board made, so nothing else reaches wt's `-w`: not a number (a window id) or one of wt's own
 * names (`new`, `last`).
 */
export const isTaskWindowName = (name: string): boolean =>
  // The number may carry a machine's prefix: `aboard-E7`.
  name.length <= 80 && /^[A-Za-z][\w-]*-(?:[A-Z][A-Z0-9]{0,2})?\d+$/.test(name);

/** "Implementing #115" / "Planning #115": the label the board links a session it started with. */
export const sessionLabel = (mode: StartSessionInput["mode"], taskNumber: number | string): string =>
  mode === "fix"
    ? `Fixing the PR of #${taskNumber}`
    : mode === "followup"
      ? `Follow-up on #${taskNumber}`
      : `${mode === "plan" ? "Planning" : mode === "orchestrate" ? "Orchestrating" : "Implementing"} #${taskNumber}`;

/**
 * The CLI's argv for a new session: its model and effort, its id, a name to find it by, and the first prompt as one
 * argument. Bypass adds the CLI's flag that skips approval prompts (`bypassFlags`).
 * Copilot CLI takes the prompt with `-i` (interactive), Antigravity fused to `-i=`; Claude Code and Codex as their
 * positional argument, after `--`.
 * Codex takes neither a session id nor a name (it picks its own id, and the session links itself), and its effort is
 * the config key `model_reasoning_effort` (checked on codex-cli 0.166.0).
 */
export function newSessionArgv(input: {
  harness: AgentHarness;
  /** The id the board picked; ignored for a harness that picks its own (`presetSessionId`). */
  sessionId: string | null;
  model: string | null;
  effort?: CliEffort | null;
  /** Absent is `default`: no flag. */
  permissions?: SessionPermissions;
  name: string;
  prompt: string;
}): string[] {
  // An effort the CLI doesn't take is left off rather than failing the session at once.
  const effort = cliEffortFor(input.harness, input.effort);
  const info = AGENT_HARNESSES[input.harness];
  const model = [
    ...(input.model ? ["--model", input.model] : []),
    ...(input.permissions === "bypass" ? bypassFlags(input.harness) : []),
  ];
  const sessionId = (): string => {
    if (!input.sessionId) throw new Error(`${info.label} needs a session id`);
    return input.sessionId;
  };
  switch (input.harness) {
    case "codex":
      // `--` ends the options, so a prompt starting with "-" (a Markdown list item) isn't read as one.
      return [info.cli, ...model, ...(effort ? ["-c", `model_reasoning_effort=${effort}`] : []), "--", input.prompt];
    case "claude-code":
      return [
        info.cli,
        ...model,
        ...(effort ? ["--effort", effort] : []),
        "--session-id",
        sessionId(),
        "--name",
        input.name,
        "--",
        input.prompt,
      ];
    case "copilot-cli":
      return [
        info.cli,
        ...model,
        ...(effort ? ["--reasoning-effort", effort] : []),
        "--session-id",
        sessionId(),
        "--name",
        input.name,
        "-i",
        input.prompt,
      ];
    case "antigravity":
      // agy takes no session id or name: it picks its own id, and the session links itself. Its parser reads `-i X`
      // as a flag when X looks like one (a Markdown list item); `-i=X` is always the prompt (checked on agy 1.5.19).
      return [info.cli, ...model, ...(effort ? ["--effort", effort] : []), `-i=${input.prompt}`];
    default:
      return assertNever(input.harness, "harness");
  }
}
