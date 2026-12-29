import { taskLabel, taskNumberText, type NumberedTask } from "./taskNumbers.ts";
import { startedSessionLine, type AgentHarness } from "./providers/agentSessions.ts";
import { BRAND } from "./brand.ts";
import { onBoardServer, RUN_MCP_NAME } from "./access/connectors.ts";
import { describeChoice, resolveTaskModel, type ModelProfile } from "./providers/modelProfiles.ts";
import { modelTierDescription, type ModelTiers } from "./providers/modelTiers.ts";
import type { Project, TaskSummary } from "./schemas.ts";
import { checkChoice, checkPlanLine, MOCKUP_FIRST_SUBAGENT, MOCKUP_FIRST_WORK } from "./checkWithUser.ts";
import { taskTarget, type TargetFields } from "./delivery.ts";
import { QUICK_PLAN_RULES, type PlanDepth } from "./planDepth.ts";
import {
  SELF_LINK_ENV_RULE,
  SELF_LINK_FAILED,
  SELF_LINK_RULES,
  sessionLinkLine,
  t3ThreadLinkLine,
} from "./selfLink.ts";
import { activeWorkingBranch } from "./taskBranches.ts";

/**
 * "work" picks the task up; "plan" asks the agent for a plan first, with the user or by itself (PlanDepth); "orchestrate" (epics
 * only) has the agent start the epic's tasks in other sessions and see them through; "followup" (tasks in Review or
 * Done) opens a session on finished work to ask about, test or investigate it, without reopening the task.
 */
export type HandoffMode = "work" | "plan" | "orchestrate" | "followup";

/** Every hand-off mode, for the MCP tools' enums. */
export const HANDOFF_MODES = ["work", "plan", "orchestrate", "followup"] as const satisfies readonly HandoffMode[];

/** What a session started on a task is for: a hand-off mode, or fixing a pull request's branch. */
export type SessionKind = HandoffMode | "fix";

/**
 * Whether a kind of session writes the task's code (its branch, worktree and commits) (ADR 0020). One that does runs
 * where the task's code is; one that doesn't may in time run anywhere. An epic's session orchestrates: it starts
 * other sessions, which write the code, and writes none itself.
 */
const WRITES_CODE: Record<SessionKind, boolean> = {
  work: true,
  fix: true,
  plan: false,
  followup: false,
  orchestrate: false,
};

export const sessionWritesCode = (kind: SessionKind): boolean => WRITES_CODE[kind];

/**
 * Whether a T3 Code thread started with `followUp` is a follow-up: asked on a task in Review or Done, to ask about the
 * work, so it writes no code (and doesn't move the task). On a task still being worked on it does work. The board
 * saves it as one, and the T3 window doesn't offer a move for it.
 */
export const isFollowUpThread = (status: string, followUp: boolean | undefined): boolean =>
  !!followUp && (status === "review" || status === "done");

/**
 * Whether a custom hand-off's session writes code: its own `writesCode`, else by where it starts. A worktree (new, or
 * the task's) is somewhere to write code; the project's checkout is the user's own tree, where a hand-off reads.
 */
export const customHandoffWritesCode = (handoff: {
  writesCode?: boolean | undefined;
  workspace: "new_worktree" | "task_worktree" | "current";
}): boolean => handoff.writesCode ?? handoff.workspace !== "current";

export interface HandoffPromptInput {
  task: Pick<TaskSummary, "id" | "number" | "title"> &
    Partial<
      Pick<
        TaskSummary,
        | "suggestedModel"
        | "labels"
        | "kind"
        | "blocked"
        | "delivery"
        | "parent"
        | "links"
        | "status"
        | "workingBranch"
        | "autoMerge"
        | "mockupFirst"
      >
    > &
    TargetFields;
  /** Board origin, e.g. `http://127.0.0.1:5317`. */
  boardUrl: string;
  mode: HandoffMode;
  /** For mode "plan": whether the agent plans with the user (the default) or by itself. */
  planDepth?: PlanDepth | undefined;
  /** The session was started by the board and is already linked to the task. */
  linkedThread?: boolean;
  /**
   * A terminal session the board started (see sessionLaunch.ts). It is linked to the task already, unless
   * `sessionHarness` picks its own session id (Codex): then the prompt tells it to link itself.
   */
  linkedSession?: boolean;
  /** The CLI the board started the session in, with `linkedSession`. */
  sessionHarness?: AgentHarness;
  /** Names the task's suggested tier in a copied work prompt; without it the line shows the bare tier. */
  modelTiers?: ModelTiers;
  /** With `modelTiers`, names a custom model one of the task's labels picks instead of the tier. */
  modelProfiles?: readonly ModelProfile[];
  /**
   * A work prompt for a subagent started by an epic's orchestrator: it can't ask the user or run its own
   * review loop, so it reports back instead.
   */
  subagent?: boolean;
  /**
   * For a follow-up: the branch the task's code is on while it isn't on the default one (contracts' `codeBranch`), so
   * the prompt says where to find it. Null or absent means it is on the default branch.
   */
  codeBranch?: string | null;
  /**
   * What the agent reading the prompt calls the board's MCP server: RUN_MCP_NAME, the default, in what the board
   * starts with its own server; the user's own name for it in a prompt they copy or a thread on their own setup
   * (docs/features/mcp.md#connector-names).
   */
  mcpName?: string;
}

/**
 * What an implementing agent is told about the plan's Screen capture step (the planning skill adds one to every UI
 * task). A UI bug that lint, types and tests can't see shows up in one screenshot, but only if someone looks at it.
 */
const SCREEN_CAPTURE_LINE =
  "If the plan has a Screen capture step (UI tasks do), it is required, not optional: open the changed surface in a real browser, in each state you introduced (menus open, warnings showing, a narrow phone width where the layout can change), save the screenshots as JPEG or WebP at a sensible width (each must be under 5 MB), and look at every one. Fix anything that looks wrong and capture again before you move to Review. Then attach them with update_step(step, status: \"done\", images: [absolute paths], captions: [what each shows]). A capture you didn't look at doesn't count.";

/**
 * Epics are orchestrated. A Done task's work is finished, so a session on it is a follow-up. Backlog and plan-less
 * tasks still need a plan, so they default to planning together.
 */
export function defaultHandoffMode(
  task: Pick<TaskSummary, "status" | "progress"> & Partial<Pick<TaskSummary, "kind">>,
): HandoffMode {
  if (task.kind === "epic") return "orchestrate";
  if (task.status === "done") return "followup";
  return task.status === "backlog" || task.progress.total === 0 ? "plan" : "work";
}

/**
 * Why a mode doesn't fit a task, or null when it does: epics are only orchestrated, follow-ups are only on finished
 * work (Review or Done), and only work prompts go to subagents.
 */
export function handoffModeError(
  task: Pick<TaskSummary, "number"> & Partial<Pick<TaskSummary, "kind" | "progress" | "manual" | "status">>,
  mode: HandoffMode,
  subagent = false,
): string | null {
  if (task.manual) {
    return `${taskLabel(task)} is a manual task: it is for people to do, so no agent session is started on it. Make it a code task first (update_task manual: false) if an agent should work on it.`;
  }
  const epic = task.kind === "epic";
  if (epic && mode !== "orchestrate") {
    return `${taskLabel(task)} is an epic: its prompt is mode "orchestrate". Hand off its tasks with their own prompts.`;
  }
  if (!epic && mode === "orchestrate") return `${taskLabel(task)} isn't an epic; only epics are orchestrated`;
  if (mode === "followup" && task.status !== undefined && task.status !== "review" && task.status !== "done") {
    return `${taskLabel(task)} isn't finished: a follow-up is for a task in Review or Done. Use mode "work" to work on it.`;
  }
  if (subagent && mode !== "work") {
    return "Only work prompts go to subagents: a subagent can't plan with the user or orchestrate. Draft unplanned tasks' plans yourself.";
  }
  // The user approves a plan before its task starts; a subagent can't ask them.
  if (subagent && task.progress?.total === 0) {
    return `${taskLabel(task)} has no plan yet. Draft one, get the user's approval and save it with set_plan before starting a subagent on it.`;
  }
  return null;
}

export function taskBoardUrl(boardUrl: string, taskId: string): string {
  return `${boardUrl.replace(/\/+$/, "")}/?task=${encodeURIComponent(taskId)}`;
}

/**
 * The link people copy and paste: the task by its number (`/?task=378`, `/?task=E7`), which the web app turns into the
 * uuid when it opens. Numbers belong to one board, so prompts that must hold up elsewhere keep `taskBoardUrl`.
 */
export function taskShortUrl(boardUrl: string, task: NumberedTask): string {
  return taskBoardUrl(boardUrl, taskNumberText(task));
}

/**
 * Short pointer to a task for starting a session on it ad hoc (merge conflicts, a follow-up). Unlike
 * taskHandoffPrompt it prescribes no workflow; the uuid works across projects where `#N` would not.
 */
export function taskReferenceLine({
  task,
  boardUrl,
  mcpName = RUN_MCP_NAME,
}: Omit<HandoffPromptInput, "mode" | "linkedThread" | "modelTiers">): string {
  return [
    `${taskLabel(task)} "${task.title}"`,
    `Board: ${taskBoardUrl(boardUrl, task.id)}`,
    `Call get_task("${task.id}") ${onBoardServer(mcpName)}, then continue from the current step.`,
  ].join("\n");
}

/**
 * "Suggested model: standard (Sonnet 5.5): reason. ..." for a copied work prompt, or null when the task has no
 * suggestion. A custom model one of the task's labels picks (`modelProfiles`) is named instead of the tier. A
 * board-started thread already runs on the model picked in the dialog, so callers skip it there.
 */
export function suggestedModelLine(
  task: Partial<Pick<TaskSummary, "suggestedModel" | "labels">>,
  modelTiers: ModelTiers | undefined,
  advice = "Switch your session's model if it differs.",
  modelProfiles: readonly ModelProfile[] = [],
): string | null {
  if (modelTiers && modelProfiles.length > 0) {
    const model = resolveTaskModel(
      { labels: task.labels ?? [], suggestedModel: task.suggestedModel ?? null },
      { modelTiers, modelProfiles },
    );
    if (model.source === "label" && model.profile) {
      const named = describeChoice(model);
      return `Model: ${named}, picked by the task's label ${model.label}. ${advice}`;
    }
  }
  const suggestion = task.suggestedModel;
  if (!suggestion) return null;
  const description = modelTiers ? modelTierDescription(modelTiers, suggestion.tier) : null;
  const name = description ? `${suggestion.tier} (${description})` : suggestion.tier;
  const reason = suggestion.reason ? `: ${suggestion.reason.replace(/[.\s]+$/, "")}` : "";
  return `Suggested model: ${name}${reason}. ${advice}`;
}

/** What an agent is told of a target branch that isn't the board's: gh in a fork or a renamed default gets it wrong. */
const intoTarget = (branch: string): string =>
  `start from \`origin/${branch}\` and open your pull request against \`${branch}\` (\`gh pr create --base ${branch}\`)`;

/**
 * For a task whose work goes into a named branch (its own target, its epic's branch or its project's default): where it
 * starts and where its pull request goes. Null for a task of the repository's default branch.
 */
export function targetBranchLine(task: HandoffPromptInput["task"]): string | null {
  const { branch, source } = taskTarget(task);
  if (!branch) return null;
  if (source === "task") {
    return `This task's target branch is \`${branch}\`: ${intoTarget(branch)}. Don't merge it yourself.`;
  }
  if (source === "project") {
    return `This project's work goes into \`${branch}\`: ${intoTarget(branch)}. Don't merge it yourself.`;
  }
  const epic = task.parent ? `epic ${taskLabel(task.parent)}` : "its epic";
  return (
    `This task is in ${epic}, which is delivered through the integration branch \`${branch}\`: branch from ` +
    `\`origin/${branch}\` (not the default branch) and open your pull request against \`${branch}\` ` +
    `(\`gh pr create --base ${branch}\`). Sail merges it there once its review is finished and its checks pass; ` +
    "don't merge it yourself."
  );
}

/**
 * For a task that was reassigned from one machine to another: the branch its work goes on now, and the ones it must
 * leave alone (fleet.md#handover-branches). Null for every other task.
 */
export function workingBranchLine(task: Pick<HandoffPromptInput["task"], "workingBranch" | "links">): string | null {
  const working = task.workingBranch;
  if (!working) return null;
  const old = working.retired.map((branch) => `\`${branch}\``).join(", ");
  const record = old
    ? ` Never push to ${old}: ${working.retired.length === 1 ? "it is" : "they are"} kept as a record.`
    : "";
  if (!working.name) {
    return `This task came from another machine, which had pushed nothing to carry on from: start a new branch for it.${record}`;
  }
  if (!activeWorkingBranch(task)) {
    return `This task came from another machine, and the pull request from its branch \`${working.name}\` has merged: start a new branch for what is left.${record}`;
  }
  return (
    `This task came from another machine. Its work goes on on \`${working.name}\`, a fresh branch made from ` +
    `\`${working.from}\` at ${working.base!.slice(0, 7)}: start from \`origin/${working.name}\`, push there and have the ` +
    `task's pull request come from it.${record}`
  );
}

/**
 * Prompt that hands a task to an agent session (pasted into any harness, or sent as a T3 thread's first
 * message). It points at the task instead of copying it, so the agent reads the live plan and notes.
 */
export function taskHandoffPrompt({
  task,
  boardUrl,
  mode,
  planDepth = "with_user",
  linkedThread = false,
  linkedSession = false,
  sessionHarness,
  modelTiers,
  modelProfiles,
  subagent = false,
  codeBranch = null,
  mcpName = RUN_MCP_NAME,
}: HandoffPromptInput): string {
  const ref = `${taskLabel(task)} "${task.title}"`;
  const on = onBoardServer(mcpName);
  const getTask = `Call get_task("${task.id}") ${on}`;
  // What a board-started session is told about its link, or null when the board didn't start one.
  const started = (label: string, target: "the task" | "the epic" = "the task") =>
    linkedSession ? startedSessionLine(sessionHarness ?? null, label, target) : null;
  if (mode === "orchestrate") {
    return orchestratePrompt(task, boardUrl, on, {
      linkedThread,
      started: started(`Orchestrating ${taskLabel(task)}`, "the epic"),
    });
  }
  if (mode === "followup") {
    return followupPrompt(task, boardUrl, on, {
      linkedThread,
      started: started(`Follow-up on ${taskLabel(task)}`),
      codeBranch,
    });
  }
  if (subagent) return subagentPrompt(task, boardUrl, on);
  const quick = mode === "plan" && planDepth === "quick";
  const planned = mode === "plan" ? checkPlanLine(task, planDepth) : null;
  const lines = quick
    ? [
        `Write a quick plan for ${ref} from the ${BRAND.id} task board, by yourself.`,
        `Board: ${taskBoardUrl(boardUrl, task.id)}`,
        "",
        `${getTask} to read the task, then look at the code it touches.`,
        ...QUICK_PLAN_RULES.map((rule) => `- ${rule}`),
        "Don't implement anything.",
        ...(planned ? ["", planned] : []),
      ]
    : mode === "plan"
      ? [
          `Let's plan ${ref} from the ${BRAND.id} task board together.`,
          `Board: ${taskBoardUrl(boardUrl, task.id)}`,
          "",
          "This has no plan yet. I want to shape the plan with you before any code is written.",
          `1. ${getTask} to read the task, then explore the relevant code.`,
          "2. Ask me clarifying questions about scope, approach and anything ambiguous. If get_task's Check with the user line says I haven't chosen, ask me that too, and set it with update_task(checkWithUser) once I've answered.",
          "3. Propose a plan: phases of 3-8 concrete, verifiable steps, plus the key decisions for the plan context. Print it in full as its own message first, and only then ask me about it (never put the plan only inside a question dialog).",
          "4. Once I agree, save it with set_plan and move the task to planned with move_task. If the result asks about the Sail flag, ask me whether to flag the task and set it with update_task only once I've answered. End the turn with a message that restates the plan you saved: some apps collapse everything but a turn's last message.",
          "Don't implement anything yet.",
          ...(planned ? ["", planned] : []),
        ]
      : [
          `Let's work on ${ref} from the ${BRAND.id} task board.`,
          `Board: ${taskBoardUrl(boardUrl, task.id)}`,
          "",
          `${getTask} first: it has the description, plan, current step and latest handover notes.`,
          `Then follow the ${BRAND.id} skill: write a plan with set_plan if there isn't one, pick up from the current step, keep steps current with update_step (mark each in_progress when you start it and done the moment it finishes, never all at the end of a phase), link any PR you open, and finish with an add_note handover.`,
          SCREEN_CAPTURE_LINE,
          "If a plan result asks about the Sail flag, ask me whether to flag the task and set it with update_task only once I've answered. You can flag tasks but never change Sail's settings.",
          ...(task.blocked
            ? [
                `This task is blocked: get_task lists what it waits on under "Blocked by". Don't start it until those are Done; tell me what it waits on instead.`,
              ]
            : []),
        ];
  if (mode === "work" && checkChoice(task) === "mockup_first") lines.push("", MOCKUP_FIRST_WORK);
  const branch = mode === "work" ? targetBranchLine(task) : null;
  if (branch) lines.push("", branch);
  const working = mode === "work" ? workingBranchLine(task) : null;
  if (working) lines.push("", working);
  // Planning sessions ignore the suggestion: it is about implementing, and planning is often a stronger model.
  const model =
    mode === "work" && !linkedThread && !linkedSession
      ? suggestedModelLine(task, modelTiers, undefined, modelProfiles)
      : null;
  if (model) lines.push("", model);
  if (linkedSession) {
    lines.push(
      "",
      `${started(`${mode === "plan" ? "Planning" : "Implementing"} ${taskLabel(task)}`)} Link the task to its ticket with ` +
        "link if it has one.",
    );
    return lines.join("\n");
  }
  lines.push(
    "",
    linkedThread
      ? "This thread is already linked to the task; don't link it again."
      : `Link the task to its ticket with link if it has one. ${t3ThreadLinkLine("to the task")}`,
    sessionLinkLine({ label: `${mode === "plan" ? "Planning" : "Implementing"} ${taskLabel(task)}`, also: true }),
    SELF_LINK_RULES,
  );
  return lines.join("\n");
}

/** Where a finished task's code is: its epic's or its target branch while only there, its open PR, else the default branch. */
function followupCodeLine(task: HandoffPromptInput["task"], codeBranch: string | null): string {
  const prs = (task.links ?? []).filter((l) => l.kind === "pr").map((l) => l.url);
  const prText = prs.length === 0 ? "" : `Its pull request${prs.length === 1 ? "" : "s"}: ${prs.join(", ")}. `;
  if (codeBranch && codeBranch !== task.integrationBranch) {
    return (
      `${prText}It merged into \`${codeBranch}\`, its target branch, and the board hasn't seen that branch merge into the ` +
      `default branch since: the code is on \`origin/${codeBranch}\`.`
    );
  }
  if (codeBranch) {
    const epic = task.parent ? `epic ${taskLabel(task.parent)}` : "its epic";
    return (
      `${prText}It merged into the integration branch \`${codeBranch}\` of ${epic}, which hasn't merged into the ` +
      `default branch yet: the code is on \`origin/${codeBranch}\`, not on the default branch.`
    );
  }
  if (task.status === "review") {
    return `${prText}It is in Review, so its code may still be only on its pull request's branch.`;
  }
  return `${prText}Its code is on the default branch, unless get_task's links show its pull request didn't merge.`;
}

/**
 * The follow-up prompt: a session on a finished task (Review or Done) to test, investigate or fix something about it
 * with the user. It leaves the task where it is; new work becomes a backlog task. It never links a T3 thread itself:
 * a thread the board starts for a follow-up is marked as one so board messages keep going to the implementing thread,
 * and one an agent linked would not be.
 */
function followupPrompt(
  task: HandoffPromptInput["task"],
  boardUrl: string,
  on: string,
  linked: { linkedThread: boolean; started: string | null; codeBranch: string | null },
): string {
  const where = task.status === "review" ? "in Review" : "finished";
  return [
    `Let's follow up on ${taskLabel(task)} "${task.title}" from the ${BRAND.id} task board. Its work is ${where}.`,
    `Board: ${taskBoardUrl(boardUrl, task.id)}`,
    "",
    `1. Call get_task("${task.id}") ${on} to see what was done: the plan, its step notes and the handover notes.`,
    `2. ${followupCodeLine(task, linked.codeBranch)}`,
    "3. Ask me what I want to do: test it, investigate something about it, or fix a problem I found. Don't change anything before I've said.",
    "Don't move the task, change its plan or steps, or reopen it: its work is done. If we find something new to do, suggest a backlog task for it with add_to_backlog and add it once I agree. " +
      (linked.codeBranch
        ? `If I ask you to fix something here, work on a new branch from \`origin/${linked.codeBranch}\`, open a pull request against \`${linked.codeBranch}\` (\`gh pr create --base ${linked.codeBranch}\`), not the default branch, which would take ${taskTarget(task).source === "epic" ? "the whole unmerged epic" : "everything else on that branch"} with it, and link it to the task`
        : "If I ask you to fix something here, work on a new branch from where the code is, open a pull request and link it to the task") +
      "; still leave the task's status and plan alone.",
    "",
    ...(linked.started
      ? [linked.started]
      : linked.linkedThread
        ? ["This thread is already linked to the task; don't link it again."]
        : [
            `${sessionLinkLine({ label: `Follow-up on ${taskLabel(task)}` })} Don't link a T3 thread to the task: the board ` +
              "would take it for the thread that did the work.",
            `${SELF_LINK_ENV_RULE} ${SELF_LINK_FAILED}`,
          ]),
  ].join("\n");
}

/**
 * The work prompt for a subagent an orchestrator started. A subagent can't talk to the user and (in most harnesses)
 * can't start subagents of its own, so it stops at questions and at an open review round and reports back.
 */
function subagentPrompt(task: HandoffPromptInput["task"], boardUrl: string, on: string): string {
  const ref = `${taskLabel(task)} "${task.title}"`;
  return [
    `Work on ${ref} from the ${BRAND.id} task board. You are a subagent: the session that started you is orchestrating this task's epic and reads your report.`,
    `Board: ${taskBoardUrl(boardUrl, task.id)}`,
    "",
    `Call get_task("${task.id}") ${on} first: it has the description, plan, current step and latest handover notes.`,
    `Then follow the ${BRAND.id} skill: pick up from the current step, keep steps current with update_step (mark each in_progress when you start it and done the moment it finishes, never all at the end of a phase) and work in the git worktree or branch you were given.`,
    ...[targetBranchLine(task), workingBranchLine(task)].filter((line): line is string => line !== null),
    ...(checkChoice(task) === "mockup_first" ? [MOCKUP_FIRST_SUBAGENT] : []),
    SCREEN_CAPTURE_LINE,
    "You can't ask the user anything. If you need an answer, mark the step blocked with a note saying what you need, then stop and report back. Don't set the task's Sail flag: that is the user's call.",
    "When the work is done, move_task to review. If the result says a review round is open, don't run the review loop and don't open a pull request, even though the result describes the loop and a self-review: stop and report back that round's number, as the orchestrator runs the review. If no round opens, open the pull request and link it.",
    "Leave an add_note handover on the task, and end your reply with a short report: what you did, the task's status and anything the orchestrator has to act on.",
    "",
    "Link the task to its ticket with link if it has one. Don't link a T3 thread: you run inside the orchestrator's session.",
  ].join("\n");
}

/** For the orchestrator, whichever way the epic is delivered: the first target that is set wins (`taskTarget`). */
const ownTargets =
  "A task whose get_task has a `Target:` line goes into the branch that names instead: start_task_thread starts it from " +
  "there, and a subagent's worktree has to be made from there (`origin/<that branch>`)";

/** What the orchestrator is told about the epic's delivery: the branch its tasks use, or the question to ask. */
function orchestrateDeliveryLines(task: HandoffPromptInput["task"]): string[] {
  const branch = task.integrationBranch;
  if (branch) {
    return [
      `   This epic is delivered through the integration branch \`${branch}\`: each task starts from it and opens its pull request against it, and Sail merges the pull request there once its review is finished and its checks pass. start_task_thread starts from it by itself; give subagents worktrees from \`origin/${branch}\`. A task blocked by another starts once that one is Done, which is when its pull request merged into the branch. I merge the epic's own pull request into the default branch, and the epic stays in Review until then even when all its tasks are Done (epic_overview says what it waits for). Don't mark it merged yourself; if I tell you it merged some other way, move_task(epic, done) records that.`,
      `   ${ownTargets}, and Sail merges it there only if I set it to never check with me.`,
    ];
  }
  const project = task.projectTargetBranch;
  const where =
    `   Each task starts from ${project ? `\`origin/${project}\`, this project's target branch,` : "the default branch"} and opens ` +
    `its pull request against it. ${ownTargets}.`;
  if (task.delivery) return [where];
  return [
    where,
    "   If epic_overview says the epic's delivery isn't chosen, ask me before starting anything whether to deliver it through pull requests to main (or to where each task's target says) or an integration branch (it explains both), and set it with update_task only once I've answered.",
  ];
}

/**
 * The epic prompt: start the epic's tasks in other sessions, by the first route the harness supports, and see them
 * through. Harnesses are named only as examples, so it reads right in any of them.
 */
function orchestratePrompt(
  task: HandoffPromptInput["task"],
  boardUrl: string,
  on: string,
  linked: { linkedThread: boolean; started: string | null },
): string {
  const ref = taskLabel(task);
  const overview = `epic_overview("${task.id}")`;
  return [
    `Let's run the epic ${taskLabel(task)} "${task.title}" from the ${BRAND.id} task board: start its tasks and see them through to review.`,
    `Board: ${taskBoardUrl(boardUrl, task.id)}`,
    "",
    `1. Call ${overview} ${on}: it lists the epic's tasks with their status, plan progress, current step and sessions. get_task("${task.id}") adds the epic's description.`,
    "2. Tasks without a plan (in Backlog): read each with get_task and explore the code, then draft a plan for each. Show me the drafts together, and once I approve save each with set_plan (with suggestedModel) and move_task it to planned. Don't start a task before its plan is approved.",
    '3. Work out which tasks can run in parallel and which must wait for another (one builds on another, or they change the same files). Leave out tasks that are done, in review or already have a session working on them, and tasks that are blocked (epic_overview shows "blocked by #N"): start those once what blocks them is Done. Tell me the order before starting anything.',
    ...orchestrateDeliveryLines(task),
    "4. Start each task by the first route that works here:",
    '   - T3 Code threads, for the tasks epic_overview says start_task_thread can start: start_task_thread(task) for each (via: "session" where it offers only a CLI session). Each gets its own worktree (pass baseRef when a task builds on another\'s branch), runs its own review loop, and its live status shows in epic_overview.',
    "   - Subagents, if you can start them (Claude Code's Agent tool, or your harness's equivalent): one per task, with get_handoff_prompt(task, subagent: true) as its prompt. Start it on the model of the task's suggested tier if you can choose one. Give each its own git worktree and branch when they run in parallel (your harness's worktree isolation, or git worktree add), otherwise run them one at a time.",
    "   - Otherwise, give me get_handoff_prompt(task) for each, and I'll paste them into new sessions.",
    `5. Keep track with ${overview}: progress, current step, blocked steps, review rounds and each task's last note. Answer a blocked step yourself if you can, else ask me. A task set to Mockup first stops at its step for my pick: that one is always mine, so show me the link and wait, then tell its session what I picked. To tell a session something, use message_task_thread for a T3 thread, message a subagent directly if your harness allows it, else add_note on its task, which a session reads on its next get_task.`,
    "6. A subagent stops when its move to Review opens a review round and reports the round. Run the loop for it. First read the task with get_task: if its latest round was already submitted (the board's own reviewer can take a round nobody picked up) and left blocking or major findings open, start with the fixes below. Otherwise call start_review(task) for the open round's reviewer brief and give it to a fresh reviewer subagent working in the task's worktree; once it has submitted, have an implementer subagent in the task's worktree fix the open findings and mark each with resolve_finding. When the implementer has resolved the last blocking or major finding the board opens the next round itself: call start_review(task) for its brief and give it to a new reviewer. When the loop ends, have the implementer open the pull request and link it. If start_review says the round is already being reviewed, the board's own reviewer has it: check back with get_task. T3 threads and sessions I started run their own review loop.",
    `7. Don't set_plan, move or review the epic itself: its status follows its tasks. Finish with add_note on ${ref}: which tasks started by which route, where each is, and what's left.`,
    "",
    ...(linked.started
      ? [linked.started]
      : linked.linkedThread
        ? ["This thread is already linked to the epic; don't link it again."]
        : [
            t3ThreadLinkLine(`to ${ref}`),
            sessionLinkLine({ label: `Orchestrating ${ref}`, also: true }),
            SELF_LINK_RULES,
          ]),
  ].join("\n");
}

/**
 * The project-level hand-off, "Suggest epics": an agent groups the project's open tasks into epics with the user.
 * It only groups; planning and starting the tasks is each epic's own hand-off.
 */
export function suggestEpicsPrompt({
  project,
  boardUrl,
  mcpName = RUN_MCP_NAME,
}: {
  project: Pick<Project, "id" | "title">;
  /** Board origin, e.g. `http://127.0.0.1:5317`. */
  boardUrl: string;
  /** What the agent calls the board's MCP server (HandoffPromptInput's `mcpName`). */
  mcpName?: string;
}): string {
  return [
    `Let's group the open work in the ${project.title} project on the ${BRAND.id} task board into epics.`,
    `Board: ${boardUrl.replace(/\/+$/, "")}/`,
    "",
    `1. Call board_overview(projectId: "${project.id}") ${onBoardServer(mcpName)}: it lists the project's open tasks, which epic each is in, and its open epics. Read a task with get_task when its title doesn't say enough.`,
    "2. Propose epics: groups of tasks that together make one larger feature or change. Give each a title, a one-line description and its tasks, and say which tasks belong in an epic that already exists. Leave out tasks that stand alone (not everything needs an epic), and leave tasks already in an epic where they are unless you think one is misplaced; then say so and why.",
    "3. Wait for me to agree or change the groups.",
    `4. Then create each new epic with create_epic(projectId: "${project.id}", title, description, tasks: ["#4", "#5"]), and move tasks into existing epics with update_task(task, epic: "#N").`,
    "Don't plan, start or move any task: this is only about grouping. Finish with a short list of the epics and their tasks.",
  ].join("\n");
}
