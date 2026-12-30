import type {
  BaseMergeCheckResult,
  PR_BASE_MERGE_CHECK_OPERATION,
  AgentSessionRef,
  CarriedSkills,
  T3ThreadRef,
  AgentHarness,
  SailEngineSettings,
  SailRunDeferral,
  SailField,
  SailRun,
  AutomationGroup,
  ModelChoice,
  OperationId,
  Project,
  RequestShapeId,
  TaskSummary,
} from "@repo/contracts";
import type { z } from "zod";
import type { GitHostActions } from "../integrations/git/gitHosts.ts";
import type { AgentAccess } from "../integrations/agents/headlessAgent.ts";
import type { RunModelUsage } from "../integrations/usage/runUsage.ts";
import type { RunToolScope } from "../mcp/runTokens.ts";
import type { Services } from "../services/types.ts";

/** Config values keyed by field. */
export type AutomationConfig = Record<string, unknown>;

/** Something an automation wants to do. The engine records it as a run unless its dedupe key already has one. */
export interface Candidate {
  /** Changes exactly when the automation should act again, e.g. `review:pr:<headSha>`. */
  dedupeKey: string;
  /** What the action will do, as a phrase that reads after "Would" ("archive #42"): the run's summary, prefixed in dry-run. */
  summary: string;
  taskId?: string | null;
  /** Only for candidates with no task (a task's project is used); null is a board-wide candidate. */
  projectId?: string | null;
  /** Anything the check found that the action needs. */
  data?: unknown;
  /** What the action would run (a filled prompt, a command): kept on a dry run's record. */
  preview?: string;
  /** The action starts no agent (Fix PRs giving up), so an agent automation's limit on agents at once doesn't hold it. */
  startsNoAgent?: boolean;
  /** Kept on the run's record from the start, a dry run's included; an output the action returns replaces it. */
  output?: Record<string, unknown>;
  /**
   * The git host the action works on (a PR's `github.com`). While a run deferred for that host's API rate limit waits
   * for the reset, the engine holds the candidate unrecorded, rather than start work the host would refuse.
   */
  gitHost?: string;
}

/** One project where the automation is on, with its effective config there. */
export interface ProjectScope<C> {
  project: Project;
  config: C;
  /**
   * Nothing runs for real here: the automation is in Preview in the project and no epic
   * of it switches it on for real. The engine still decides each candidate's dry run on its own task's scopes.
   */
  dryRun: boolean;
}

export interface CheckContext<C> {
  services: Services;
  engine: SailEngineSettings;
  /**
   * Nothing of this automation runs for real anywhere: every scope it is on in is in Preview. Where scopes differ,
   * `ProjectScope.dryRun` says it per project.
   */
  dryRun: boolean;
  now: Date;
  /** The engine's clock, for work a check started that ends after the pass (`now` is the pass's time). */
  clock?: () => Date;
  /**
   * Projects where the automation is on, or has an epic it is on for (then the check sees the whole project, and the
   * engine drops the tasks the epic's setting doesn't reach). `config` is the project's. Only candidates in these (or
   * board-wide ones while `board` is set) count.
   */
  projects: ReadonlyArray<ProjectScope<C>>;
  /** The board-level config when the automation is on for the board itself; null otherwise. */
  board: C | null;
  /**
   * Asks for another pass soon. For a check that started work in the background (a custom automation's check script)
   * and has candidates once it ends; the engine's minute tick would get there too, only later.
   */
  wake?: () => void;
  /**
   * Asks for a pass at `at` (ms since the epoch), for a check that holds something back until a time it knows: it goes
   * on then, not at the next minute tick. A time that has passed asks for nothing. The check asks again on every pass it
   * still waits: only the earliest time asked for is kept.
   */
  wakeAt?: (at: number) => void;
  /** Reads on the git host, for a check that finds its work there (Review PRs' other people's PRs). */
  gitHosts?: GitHostActions;
  /** The repository a project's folder pushes to (its `origin`), or null when it has none the board can read. */
  repoOf?: (project: Project) => Promise<{ host: string; repo: string } | null>;
  /** Whether other people's PRs in the project are this server's to review (Placement.reviewsOthersIn). */
  reviewsOthersIn?: (projectId: string) => boolean;
  /**
   * Whether starting this task only hands it to a machine whose own Sail starts it (Placement.handsOver): such a
   * start runs no agent here. Unset on a runner.
   */
  handsOver?: (taskId: string) => boolean;
  /** Whether a machine is handed only as many tasks as it has room to start (Placement.handsOverByRoom). */
  handsOverByRoom?: boolean;
  /** The machine the board would pick now for a task on Any machine (Placement.picksFor). Unset off a cloud server. */
  picksFor?: (taskId: string, roomOf: (machineId: string) => number) => string | null;
  /**
   * Whether this server acts on the task's candidates (Placement.owns): false for a task a machine that runs Sail
   * holds. The engine drops the others anyway; a check that shares out room leaves them out first.
   */
  ownsTask?: (taskId: string) => boolean;
}

/** What a runner recorded about an agent action. `needsAttention` flags the run however its action ends. */
export type RunPatch = Partial<
  Pick<
    SailRun,
    | "runner"
    | "sessionId"
    | "threadUrl"
    | "worktreePath"
    | "checkoutPath"
    | "costUsd"
    | "detail"
    | "exitCode"
    | "model"
    | "needsAttention"
  >
>;

export interface ActionContext<C> {
  services: Services;
  /** Starts agent work; only for automations with needsAgent. What it records goes on this run as it happens. */
  runner: { start(request: RunnerRequest): Promise<RunnerResult> };
  /** What it may do on the git host a PR is on (gitHostActions). */
  gitHosts: GitHostActions;
  /** Has a machine with the project's checkout check how a PR's head moved, and the merged head (Review PRs). */
  baseMergeCheck: BaseMergeCheck;
  engine: SailEngineSettings;
  /** Where the user opens the board, e.g. `http://127.0.0.1:5317`, for prompts that point an agent at a task. */
  boardUrl: string;
  /** The effective config for the candidate's project (or the board's). */
  config: C;
  run: SailRun;
  /** The actor for any change the action makes. */
  actor: string;
  /** Records runner details on the run while the action is still going. */
  update(patch: RunPatch): void;
  /**
   * Whether the run is still wanted: its automation still on where it was recorded, not paused or put in Preview. Work
   * the action sends elsewhere asks it before each try (fleet.md#the-dispatch-fence).
   */
  stillWanted?: () => boolean;
}

export interface ActionResult extends RunPatch {
  /** Defaults to succeeded. */
  status?: "succeeded" | "failed" | "skipped";
  /** Replaces the run's summary with what actually happened. */
  summary?: string;
  error?: string;
  /** With `skipped`: the work was put off, not dropped (the PR's head moved), and is shown as Deferred. */
  deferred?: SailRunDeferral;
  /**
   * With `skipped`: the run did nothing and its work may still be wanted later (its task went back to Backlog). Its key
   * is retired as by `retry`, so a later pass can take the work up again.
   */
  release?: boolean;
  /** Show the run's error (or summary) on the task under Needs attention. */
  needsAttention?: boolean;
  /** Kept on the run for later automations to read, e.g. the verdict of a review. */
  output?: Record<string, unknown>;
}

/**
 * One automation: a deterministic check over board state and an action per candidate. The engine resolves scopes,
 * dedupes, applies the limits and records runs; the automation only finds work and does it. It must never close or
 * delete tasks, force-push or push to the default branch. It may merge only a task's PR into its epic's integration
 * branch, or, through merge_task_pr's own path (GitHostActions.mergeAutoMergeTask), the PR of a task the user flagged
 * for auto-merge into its target branch, or the default one (docs/decisions/0008-autopilot-engine.md).
 */
export interface Automation<C extends AutomationConfig = AutomationConfig> {
  key: string;
  title: string;
  description: string;
  /** Starts an agent: counts against the limit on agents at once. */
  needsAgent: boolean;
  /** Where Settings → Automations lists it; unset is the user's own (a custom automation). */
  group?: AutomationGroup;
  /**
   * The action can take long (a shell command, or waiting on an agent) without counting as an agent run, so
   * the engine doesn't hold up the rest of its pass for it. At most SAIL_BACKGROUND_MAX of these that aren't
   * agent runs go at once. Agent automations are always like this.
   */
  background?: boolean;
  /**
   * Whether an epic can switch it on or off for its tasks (default true). Set false when its candidates are never
   * tasks in an epic: the epic's popover then leaves it out, the epic button ignores it, and the service refuses an
   * epic-scope setting for it.
   */
  epicScope?: boolean;
  /**
   * It works on a repository (default false), so the project table leaves out the General project, which has none. Only
   * the table reads it: a row's switch can't reach General, a header click clears General's own setting with the rest,
   * and the automation's own check still decides what runs.
   */
  needsRepo?: boolean;
  /**
   * It has no switch at any scope: every project is on for it, and the user's own rules (Recurring tasks) decide what
   * runs. The service refuses to switch it. Pause Sail still holds it back.
   */
  alwaysOn?: boolean;
  /**
   * The key of the built-in automation it is part of (Task sessions, of Orchestrate). It has no switch or settings of
   * its own: it is on, in Preview or off wherever that one is, its config is that one's (so give it the same schema and
   * defaults), and the service refuses to switch it. The settings page doesn't list it; the run history lists its runs
   * under that one's.
   */
  partOf?: string;
  /**
   * Its action judges every task of a project it looks over, held ones included (Orchestrate): after the board wakes,
   * a project's candidate waits until the logs of the machines holding its tasks have been read, so a task the agent
   * there carried on with overnight isn't taken for stalled.
   */
  judgesHeldTasks?: boolean;
  /**
   * Why it can't work as it is (a custom automation with an empty required tool slot), or null. The service refuses to
   * switch it on, the UI says why, and its check finds nothing meanwhile.
   */
  blocked?: string | null;
  /** `blocked` because this server is in the cloud and it starts an agent or a command: asking for it is NEEDS_RUNNER. */
  needsRunner?: boolean;
  /**
   * How a run of it that a board restart left going on a machine ends once the board reads the job's end again
   * (fleet.md#after-a-restart), and how one failed because its machine couldn't be reached is corrected once
   * it can be (fleet.md#a-machine-that-couldnt-be-reached): its `act`, which would have judged the answer,
   * is gone. `flag` (the default)
   * records what the job did and flags the run, since what the action does with the answer never happened. `finish`
   * takes a job that ended well as the run's success, for an action whose agent is the whole of the work; a function
   * does the same with a judgement of its own, given the job's result. A job that failed fails the run either way.
   */
  afterRestart?: "flag" | "finish" | ((ended: RunnerResult, ctx: { services: Services; run: SailRun }) => ActionResult);
  /**
   * Why a retry of this run of it is refused, beyond the board's own rules (a run that succeeded, was retried already
   * or is history), given the runs on its task, newest first, and the board's services (absent where the service has
   * none, as in a test catalogue); null lets it through. Fix PRs caps the fresh budgets a retried "gave up" notice
   * grants; Task sessions refuses a retry whose request could no longer run.
   */
  retryRefusal?: (run: SailRun, runs: readonly SailRun[], services?: Services) => string | null;
  /** Parses the merged config; it should give every field a default. */
  schema: z.ZodType<C>;
  /** How the UI renders the config form. */
  fields: SailField[];
  defaults: C;
  check(ctx: CheckContext<C>): Candidate[] | Promise<Candidate[]>;
  act(candidate: Candidate, ctx: ActionContext<C>): ActionResult | Promise<ActionResult>;
}

/** Keeps an automation's config type while letting registries hold automations with different ones. */
export const defineAutomation = <C extends AutomationConfig>(automation: Automation<C>): Automation => automation;

/**
 * Agent work an automation asks for. Normally on a task: the run's task is the one the agent works on. A run with no
 * task (Dream, a scheduled custom agent) is headless only, in an empty folder of its own, with no
 * worktree, no session link and no nudge.
 */
export interface RunnerRequest {
  run: SailRun;
  /** The prompt the agent starts with (or, for a nudge, the message posted). */
  prompt: string;
  /**
   * What the run is, short, for the session's name: "Review PRs · PR #73 round 1". The runner names the session with it
   * (`sailSessionName`: "#7 Task title · Sail: Review PRs · PR #73 round 1", or "Sail · Dream"
   * with no task), so leave the task's number out. That name is the session link's label, the `claude --name` and the
   * T3 thread's title.
   */
  label?: string;
  /**
   * What the run is, for its model (resolveOperationModel): the automation's Model setting, then `modelChoice`, then the
   * board's setting for the operation and its default, then the task's own model (its labels, its suggested tier).
   */
  operation: OperationId;
  /**
   * The request's entry in REQUEST_SHAPES, which the proof test runs on every offered provider. A headless run whose
   * access, lockdown, schema, run tools or tools don't match it fails before it starts (requestShapeMismatch).
   * Absent only on a request from a board too old to send one (a connected machine's).
   */
  shape?: RequestShapeId;
  /** The action's own choice of model (a custom automation's), below the automation's Model setting. */
  modelChoice?: ModelChoice | null;
  /**
   * The provider the action chose for the user's own MCP servers its tools name, over the one that has them (mcpProviderOf). Only
   * read when the run's tools name one.
   */
  mcpProvider?: AgentHarness | undefined;
  /**
   * On a machine: the providers the board knows to work there (signed in), which are looked in first for those servers.
   * Absent on a request from a board too old to say.
   */
  mcpReady?: readonly AgentHarness[] | undefined;
  /** The automation's config; the runner reads its RunnerOptions fields (runner choice, timeout, access). */
  options: AutomationConfig;
  /**
   * Set where the run was routed to this runner (a machine's runnerWork): `options.runner` already counts the task's
   * own pick for the operation and the run's model, so the runner doesn't apply them again (effectiveRunner).
   */
  runnerDecided?: boolean;
  /**
   * Why Cortex sent the run headless (effectiveRunner's note), for the machine to keep in the run's detail: that
   * outlives a restart of Cortex while the run goes. An older machine drops it, and Cortex adds it to what it reports.
   */
  headlessNote?: string;
  /** `start` (default) begins a new session; `nudge` posts the prompt into the task's live T3 thread. */
  kind?: "start" | "nudge";
  /**
   * Where a new session works. A new branch from `baseRef` (default: the default branch), or one based on an
   * existing `branch` that the agent pushes to, e.g. a pull request's. Never the default branch. `prBase` is the task's
   * target branch when one is named (its own, its epic's or its project's, `taskTarget`): the session starts from
   * origin's copy of it, and the workspace note says to open the pull request against it.
   */
  workspace?: {
    baseRef?: string | null;
    branch?: string | null;
    prBase?: string | null;
    /**
     * Start from origin's copy of `baseRef` when it has one. Set for a run sent to a connected machine, whose clone has
     * only what was pushed.
     */
    fromOrigin?: boolean;
  };
  /**
   * A task-less headless run only (it has no worktree): the project's checkout, whose default branch the run is told
   * not to push to and is denied pushing to. The run itself works in an empty temporary folder, never here. Null (a
   * project with no folder) still gets the safety note, without a branch name; leaving it out adds neither.
   */
  repo?: string | null;
  /**
   * A task-less read-only run only, with `repo`: works in a worktree of `repo` on `branch` (origin's copy) instead of an
   * empty folder, named after `tag` (`pr42`), and removed when the run ends. Review PRs reads other people's PRs so.
   */
  checkout?: { branch: string; tag: string };
  /** Headless only: `read-only` can't edit files (a reviewer); `none` has no tools at all. Defaults to edit. */
  access?: AgentAccess;
  /** Headless only: tools allowed on top of the access's list, e.g. `Bash(gh pr review *)`. */
  tools?: readonly string[];
  /** Headless only: a JSON schema the agent's answer must match, returned as `output`. */
  outputSchema?: object | null;
  /**
   * Headless read-only only: held apart from the user's setup (no MCP servers but its run tools, none of the checkout's
   * settings), but trusted to read, git history included: a PR reviewer (ADR 0055). `untrustedInput` locks down further.
   */
  isolated?: boolean;
  /**
   * Headless read-only only: the agent reads text anyone can write (a GitHub issue, a CI log). It gets no MCP servers
   * but its run tools, and no files outside its worktree on a provider that can confine reads (Codex can't).
   */
  untrustedInput?: boolean;
  /**
   * Headless only: the board's run tools for this run (docs/decisions/0013-board-served-run-tools.md). The runner mints
   * a token bound to the run and this scope before the agent starts, points the CLI at `/mcp/run` with it, and revokes
   * it when the run ends. Only a provider that can use them is picked.
   */
  runTools?: RunToolScope;
  /**
   * Headless only: the commit the worktree must be at, checked before the agent starts. A worktree at another commit
   * throws `WorktreeHeadError`.
   */
  expectHead?: string;
  /**
   * T3 only: asked before each retry while the runner waits for T3 Code to come up. False when the work is no longer
   * wanted (the task moved on meanwhile), which ends the wait with a RunAbandonedError.
   */
  stillWanted?: () => boolean;
  /**
   * Awaited right before the agent launches, after every wait (T3 Code coming up, the repository's gate, the worktree):
   * throws a RunAbandonedError to launch nothing. A machine asks Cortex here whether a start it sent still may
   * (`startCheck`, docs/features/sail.md (Start planned tasks)).
   */
  beforeLaunch?: () => Promise<void>;
  /**
   * On a machine, for a task's work Cortex sent: resolves while the job's start lease holds (ADR 0048), asking Cortex
   * again when it is old, and throws a RunAbandonedError when it doesn't. The runner awaits it after each wait (the
   * repository's gate, the worktree and its fetch, T3 Code coming up, a delayed try), and last right before the agent's
   * process or T3 Code's launch call; a refusal there removes the worktree the run made.
   */
  stillAllowed?: () => Promise<void>;
  /**
   * With `stillAllowed`: throws a RunAbandonedError unless the start lease holds right now, asking nothing. Checked
   * after `beforeLaunch`, which `stillAllowed` is asked before, so neither is stale when the start goes.
   */
  stillHolds?: () => void;
  /**
   * Headless only: ends the agent (and what it started) when aborted, failing the run with the signal's reason: the
   * task was stopped (integrations/agents/stopTask.ts).
   */
  signal?: AbortSignal;
  /**
   * The run's task, for a run a Cortex sent to a machine, which keeps no copy of its tasks (ADR 0042): read from this,
   * its project mapped to the machine's own. Nothing about it is written here: what the run would record on the task
   * (its session's or thread's link, a note) goes to `onSession`, `onThread` and the run's detail instead.
   */
  carriedTask?: TaskSummary;
  /**
   * On a machine: the task's fence count Cortex sent the run under (fleet.md#the-dispatch-fence). A stop or give-up at a
   * higher count ends it; one at this count or lower is older than its placement and leaves it alone.
   */
  fence?: number;
  /**
   * The skill the agent is told to use (a custom automation's). Sent to a machine, the run carries the board's copy of
   * it as that machine should have it (`carriedSkills`), which the machine installs before the agent starts.
   */
  skill?: string;
  /** Set where Cortex sends the run to a machine: the skills it installs there first (docs/features/mcp.md#the-boards-skills). */
  carriedSkills?: CarriedSkills;
  /** With `carriedTask`: told of the agent's session, which Cortex links on the task. */
  onSession?: (ref: AgentSessionRef) => void;
  /** With `carriedTask`: told of the T3 Code thread started for the task, which Cortex links on it. */
  onThread?: (ref: T3ThreadRef) => void;
}

/**
 * The machine the run's task is set to run on went away as the task was handed to it, on a cloud server, where the task
 * waits for that machine (fleet.md#waiting-for-a-machine). The message says why, with no full stop.
 */
export class MachineWaitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MachineWaitError";
  }
}

/** What a run's error says when a launch's answer was lost, by the command its thread can be found by. */
export const lostLaunch = (commandId: string): string =>
  `a T3 Code thread may have started from launch ${commandId}, whose answer was lost`;
/** `lostLaunch` in a message: all a machine from before `mayHaveLaunched` says of it, so the wording stays. */
export const SAYS_LOST_LAUNCH = /a T3 Code thread may have started from launch \S+, whose answer was lost/;

/** The runner stopped waiting because the request is no longer wanted (`stillWanted` said no). Not a failure. */
export class RunAbandonedError extends Error {
  /**
   * Whether Start planned gives the entry back, so a later pass tries it again: the task itself couldn't be started
   * just then (it needs approval, say, or an agent of its may still be at work), as the refusal said when it was made
   * and not by reading the rule again later.
   */
  readonly giveBack: boolean;
  /**
   * Set when a launch's answer was lost before the run was abandoned: its agent may be at work in a thread nothing
   * links, which `liveAgent` can't see, so the entry isn't given back whatever the refusal said.
   */
  mayHaveLaunched = false;
  constructor(message: string, opts: { giveBack?: boolean } = {}) {
    super(message);
    this.name = "RunAbandonedError";
    this.giveBack = opts.giveBack === true;
  }
}

/** The worktree isn't at the commit `expectHead` named. `moved` is true when it is ahead of it: the branch moved on. */
export class WorktreeHeadError extends Error {
  constructor(
    message: string,
    readonly head: string,
    readonly moved: boolean,
  ) {
    super(message);
    this.name = "WorktreeHeadError";
  }
}

/** What a runner did. A T3 run returns once the thread is started; a headless run once the agent finished. */
export interface RunnerResult extends RunPatch {
  /** The headless agent's final message; null for T3 runs. */
  result: string | null;
  /** The structured output, when an output schema was asked for. */
  output?: unknown;
  /**
   * A headless run's tokens, as its own output reported them: a run on a machine sends them back with its job, and the
   * board stores them as the run's usage (token-usage.md#on-a-connected-machine). Never part of the run's record.
   */
  usage?: readonly RunModelUsage[];
  /**
   * The full name of the model the agent said it ran on (`claude-opus-5-5` where `opus` was asked for); null or absent
   * when it didn't say. Read from `usage` before that is dropped.
   */
  usedModel?: string | null;
}

/**
 * Carries out agent work for automations: a T3 Code thread, a nudge into one, or `claude -p` in a worktree.
 * `update` records the session, thread or worktree on the run as soon as they exist, so a run that fails later
 * still shows them. Throws when the work couldn't be done; the run then fails with the error.
 */
export interface Runner {
  start(request: RunnerRequest, update?: (patch: RunPatch) => void): Promise<RunnerResult>;
}

/** The runner until one is configured: every agent action fails with a clear reason. */
/** What a machine's `pr.base-merge-check` found, and which machine it was. */
export interface BaseMergeCheckOutcome {
  machine: { id: string; name: string };
  result: BaseMergeCheckResult;
}

/**
 * Runs `pr.base-merge-check` for a task's PR on the machine that holds the task, else one with the project's checkout.
 * Throws when no machine can take it now, or it fails there.
 */
export type BaseMergeCheck = (request: {
  taskId: string;
  projectId: string;
  args: z.input<typeof PR_BASE_MERGE_CHECK_OPERATION.args>;
}) => Promise<BaseMergeCheckOutcome>;

/** Where no machine can be asked (a test, a server with no Fleet): every move is reviewed. */
export const NO_BASE_MERGE_CHECK: BaseMergeCheck = () =>
  Promise.reject(new Error("no machine is connected to check it on"));

export const NO_RUNNER: Runner = {
  start: () => Promise.reject(new Error("No agent runner is available yet")),
};
