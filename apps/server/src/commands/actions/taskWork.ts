import {
  AGENT_HARNESSES,
  approvalText,
  canRetryRun,
  defaultHandoffMode,
  FIX_GAVE_UP_KEY_PREFIX,
  handoffModeError,
  implementingThread,
  mergesUnasked,
  notStartedYet,
  originText,
  REVIEW_ROUNDS_USED_UP,
  SAIL_FIX_PRS,
  SAIL_REVIEW_PRS,
  STATUS_LABELS,
  T3_RUNTIME_MODES,
  taskLabel,
  type CommandArgs,
  type HandoffMode,
  type PlanDepth,
  type TaskDetail,
  type TaskSummary,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import type { TaskLaunched } from "../../integrations/agents/taskLaunch.ts";
import { harnessOfClient, linkText } from "../../mcp/format.ts";
import {
  agentsMayStart,
  askedMode,
  codeBranchOf,
  errorResult,
  NOT_LET,
  startRefusal,
  threadCallerRefusal,
} from "../../mcp/shared.ts";
import { freshBudgetRefusal } from "../../sail/automations/fixPrs.ts";
import { pauseEnds, pauseLines } from "../../sail/pauseText.ts";
import type { YesPassedOn } from "../../services/approvals.ts";
import { lines } from "../text.ts";
import { action, type CommandOn } from "../types.ts";
import { brief, briefLine, changedText, type TaskBrief } from "./brief.ts";

/** The other ways to start the same session: only work has a subagent's prompt, and the prompt keeps what was asked. */
function otherWays(task: TaskSummary, mode: HandoffMode, planDepth: PlanDepth | undefined): string {
  const ref = `"${taskLabel(task)}"`;
  const asked =
    planDepth === "quick" ? ', planDepth: "quick"' : mode === defaultHandoffMode(task) ? "" : `, mode: "${mode}"`;
  const paste = `give the user get_handoff_prompt(${ref}${asked}) to paste into a new session.`;
  return mode === "work"
    ? `Start it another way: a subagent with get_handoff_prompt(${ref}, subagent: true), or ${paste}`
    : `Start it another way: ${paste}`;
}

/** Failures after which T3 may have started the thread anyway (keepsCommandId on the web side). */
const MAYBE_STARTED = new Set(["unreachable", "protocol-after-send"]);

const sentence = (text: string) => text.replace(/[.\s]+$/, "");

/** What the launch chose, since no dialog showed it to anyone. */
function launchSummary(started: TaskLaunched): string {
  if (started.via === "session") {
    const { session, workspace } = started;
    const where =
      workspace.mode === "new_worktree"
        ? `a new worktree from ${workspace.baseRef}${session.branch ? ` on branch ${session.branch}` : ""}`
        : workspace.mode === "existing_worktree"
          ? `the worktree of ${workspace.branch}`
          : "the project folder itself, which isn't a git repository: start such tasks one at a time";
    return `Model ${started.model ?? "the CLI's default"}, in ${where}. Attach to it there with \`${session.command}\`.`;
  }
  const { launch } = started;
  const access = T3_RUNTIME_MODES.find((m) => m.value === launch.runtimeMode)?.label ?? launch.runtimeMode;
  const where =
    launch.workspace.mode === "new_worktree"
      ? `a new worktree from ${launch.workspace.baseRef}${launch.workspace.startFromOrigin ? " (origin's copy)" : ""}`
      : "the project folder itself, which isn't a git repository: start such tasks one at a time";
  const skipped = launch.suggestionUnavailable
    ? ` (not the suggested model: ${sentence(launch.suggestionUnavailable)})`
    : "";
  return `Model ${launch.modelSelection.model}${skipped}, access ${access}, in ${where}.`;
}

/**
 * Refuses an agent the owner hasn't let start or message threads. The owner needs no leave in their own terminal, nor
 * does the app that passes on their word; a Sail run's agent is their own.
 */
function assertLet(on: CommandOn, then: string): void {
  if (on.app || !on.caller.agent || agentsMayStart(on)) return;
  throw new AppError("VALIDATION", on.over === "cli" ? NOT_LET : `${NOT_LET}. ${then}`);
}

/**
 * On Cortex: refuses an agent that may not reach a thread on that machine (M3). Tell the user, don't go around it. The
 * owner's own terminal has a key like any program's, so it is told apart by there being no agent in it.
 */
function assertMayDirect({ ctx, fromRun, caller }: CommandOn, machine: { id: string; name: string } | null): void {
  if (ctx.config.role !== "cortex" || !caller.agent) return;
  const why = threadCallerRefusal(fromRun, machine);
  if (why) throw new AppError("NEEDS_APPROVAL", `${why}. Tell the user, and don't start or message it another way.`);
}

/** T3 shows a message as the user's own, so one that isn't says who really sent it. */
function signedMessage({ app, caller }: CommandOn, text: string): string {
  if (!caller.agent) return text;
  return app
    ? `From the user, passed on by ${caller.requester.name ?? "their app"} (sent through the board):\n\n${text}`
    : `From an orchestrating agent (sent through the board):\n\n${text}`;
}

function noThreadText({ over, app }: CommandOn, number: string): string {
  const none =
    `${number} has no T3 thread to message: none is linked, or the ones linked are archived, plan several tasks or ` +
    `were opened to ask about the finished work, which a message would interrupt.`;
  if (over === "cli") return `${none} \`tasks note\` leaves its agent a note, and \`tasks start\` starts one`;
  if (app) return `${none} Leave its agent an add_note on the task instead.`;
  return `${none} Start one with start_task_thread("${number}"), or leave the session an add_note on the task instead.`;
}

interface StoppedTask {
  task: TaskBrief;
  /** What was stopped, and what was left running. */
  stopped: string[];
  left: string[];
  /** The machine that has the task; null when none does. */
  machine: string | null;
  sailWasOff: boolean;
  /** Why nothing could be stopped, though Sail is off for the task now. */
  failed: string | null;
}

const sailOffText = ({ task, sailWasOff }: Pick<StoppedTask, "task" | "sailWasOff">): string =>
  sailWasOff
    ? `Sail was already off for ${task.number}.`
    : `Sail is now off for ${task.number}, so it won't start again by itself.`;

/**
 * What still keeps an approved task from starting by itself; empty when nothing the caller can see does, and for one that
 * has started, which the Sail flag holds back from nothing.
 */
function stillNeeds(task: TaskDetail): string {
  if (!notStartedYet(task.status)) return "";
  const needs = [
    ...(task.status === "backlog"
      ? [" It is still in Backlog: move it to Planned, with a plan, for it to start."]
      : []),
    ...(task.sail === true
      ? []
      : [" It isn't flagged for Sail, so it waits for the user to start it on the board, or to say Sail may."]),
  ];
  return needs.join("");
}

interface ApproveAnswer {
  /** The task as it was named. */
  ref: string;
  /** Null when it was refused. */
  task: TaskBrief | null;
  /** False for one that was approved already. */
  given: boolean;
  refused: { code: AppError["code"]; message: string } | null;
}

/** What was recorded for one task, and what still keeps it from starting. */
function approvedText(task: TaskDetail, given: boolean): string {
  const { approval, origin } = task.gate!;
  const from = origin ? ` It came from ${originText(origin, "the user")}.` : "";
  const how = `${given ? "is" : "was already"} approved ${approvalText(approval!, "the user")}`;
  return `${taskLabel(task)} "${task.title}" ${how}.${from}${stillNeeds(task)}`;
}

/** The answer to a yes: each task's, the refused ones with why. */
function approvedAnswer({ answers }: { answers: ApproveAnswer[] }, on: CommandOn): string {
  const { services, over } = on;
  if (over === "cli") {
    return answers
      .map(({ ref, task, given, refused }) =>
        task
          ? `${given ? "Approved" : "Approved already:"} ${briefLine(task)}`
          : `${ref} is not approved: ${refused!.message}`,
      )
      .join("\n");
  }
  const said = ({ task, given }: ApproveAnswer) => approvedText(services.tasks.detail(task!.id), given);
  const [only] = answers;
  if (answers.length === 1 && only?.task) return changedText(on, only.task, said(only));
  const approved = answers.filter((answer) => answer.task).length;
  return lines(
    `${approved} of ${answers.length} tasks ${approved === 1 ? "is" : "are"} approved.`,
    ...answers.map((answer) =>
      answer.refused
        ? `- ${answer.ref} is NOT approved. ${answer.refused.code}: ${answer.refused.message}`
        : `- ${said(answer)}`,
    ),
    approved < answers.length &&
      "Tell the user which weren't. Read one that changed again with get_task, tell them what changed, and ask again.",
  );
}

type ApproveArgs = CommandArgs<"tasks approve"> & {
  /** `label` is its number as it was asked about: by the time of the yes the task may be gone. */
  yeses: Array<{ task: string; version: string; label?: string }>;
};

/** How a task's pull request may merge with no yes of the owner's, as they are asked about it. */
const MERGES = {
  epic: "may merge into its epic's branch without you",
  flag: "may merge without you",
  asks: null,
} as const;

/** The agent a machine's call came from: by the name of its app where the board knows it, else what the app calls itself. */
function passedOnFrom(actor: string, client: string | undefined): YesPassedOn {
  const harness = harnessOfClient(client);
  return { actor, agent: harness ? AGENT_HARNESSES[harness].label : client?.trim().slice(0, 64) || null };
}

export const taskWorkActions = [
  action("tasks start", {
    run: async (args, on) => {
      const { services, ctx, actor } = on;
      const task = services.tasks.summary(services.tasks.resolveId(args.task));
      const ref = `"${taskLabel(task)}"`;
      const via = args.via ?? "t3";
      const mode: HandoffMode = askedMode(args) ?? defaultHandoffMode(task);
      const problem = handoffModeError(task, mode);
      if (problem) throw new AppError("VALIDATION", problem);
      const fallback = otherWays(task, mode, args.planDepth);
      /** Why it was refused, and what an agent does then. */
      const refused = (why: string, then: string) => (on.over === "cli" ? sentence(why) : `${sentence(why)}. ${then}`);
      assertLet(on, fallback);
      const before = startRefusal(services, task, mode);
      if (before) throw new AppError(before.code, before.message);
      if (ctx.config.role === "cortex") {
        let where: { id: string; name: string } | null;
        try {
          where = ctx.integrations.launchWhere(task.id, via);
        } catch (error) {
          if (!(error instanceof AppError)) throw error;
          throw new AppError(error.code, refused(error.message, fallback), error.details);
        }
        assertMayDirect(on, where);
      }
      let started: TaskLaunched;
      try {
        started = await ctx.integrations.launchTask(
          task.id,
          {
            via,
            mode,
            planDepth: args.planDepth,
            harness: args.harness,
            baseRef: args.baseRef,
            startFromOrigin: args.startFromOrigin,
            codeBranch: mode === "followup" ? codeBranchOf(services, task) : null,
          },
          actor(args.actor),
        );
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        const t3 = (error.details as { t3?: string } | undefined)?.t3;
        const maybe = t3 !== undefined && MAYBE_STARTED.has(t3);
        if (maybe && on.over === "cli") {
          throw new AppError(
            error.code,
            `${sentence(error.message)}. T3 Code may have started the thread anyway: run this again, which finds that thread rather than starting another`,
            error.details,
          );
        }
        const next = maybe
          ? `T3 Code may have started the thread anyway. Call start_task_thread(${ref}) again with the same ` +
            "arguments: it returns that thread rather than starting another. Don't start the task another way."
          : error.code === "NEEDS_APPROVAL"
            ? "Tell the user, and don't start the task another way."
            : fallback;
        throw new AppError(error.code, refused(error.message, next), error.details);
      }
      return {
        task: brief(on, task.id),
        /** An epic's task, which its epic's overview follows as well. */
        inEpic: task.parent !== null,
        prompt: args.planDepth === "quick" ? "quick plan" : mode,
        started,
      };
    },
    text: ({ task, inEpic, prompt, started }, { over }) => {
      const follow = `Follow it with ${inEpic ? "epic_overview" : "get_task"}`;
      if (started.via === "t3") {
        const { link } = started.launch;
        const machine = link.kind === "t3_thread" && link.ref.machine ? ` on ${link.ref.machine.name}` : "";
        return (
          `Started ${task.number} in a new T3 Code thread${machine} (${prompt} prompt) and linked it: ` +
          `${linkText(link)}\n${launchSummary(started)}` +
          (over === "mcp" ? `\n${follow}, or message it with message_task_thread("${task.number}", ...).` : "")
        );
      }
      const { session, harness } = started;
      const linked = session.linkId
        ? "and linked it"
        : "; it links itself to the task once it runs, as this CLI picks its own session id";
      return (
        `Started ${task.number} in a new ${AGENT_HARNESSES[harness].label} session on ${session.detached.machine} (${prompt} prompt) ${linked}.\n` +
        launchSummary(started) +
        (over === "mcp" ? `\n${follow}; leave it an add_note on the task to tell it something.` : "")
      );
    },
  }),

  action("tasks message", {
    run: async (args, on) => {
      const { services, ctx } = on;
      const task = services.tasks.summary(services.tasks.resolveId(args.task));
      assertLet(on, "Leave the session an add_note on the task instead.");
      // The thread is in a machine's T3 Code, which answers for itself.
      services.approvals.assertApproved(task.id);
      const thread = implementingThread(task);
      if (!thread) throw new AppError("VALIDATION", noThreadText(on, taskLabel(task)));
      if (ctx.config.role === "cortex") {
        // A link names its machine by the runner's instance id; the message goes to the machine holding the task.
        // Both must be the caller's own.
        const there = thread.ref.machine;
        const known = there ? services.fleet.byInstance(there.id) : null;
        assertMayDirect(on, known ? { id: known.id, name: known.name } : there ? { id: "", name: there.name } : null);
        const hold = services.holds.get(task.id);
        if (hold) assertMayDirect(on, { id: hold.machineId, name: services.fleet.get(hold.machineId).name });
      }
      await ctx.integrations.messageT3Thread(thread, signedMessage(on, args.text));
      return { task: brief(on, task.id), thread };
    },
    text: ({ task, thread }) => `Sent to ${task.number}'s thread: ${linkText(thread)}`,
  }),

  action("tasks merge", {
    run: async (args, on) => {
      const { services, ctx, actor } = on;
      const { task, ...merged } = await ctx.integrations.mergeTaskPr(
        services.tasks.resolveId(args.task),
        { method: args.method, self: args.self },
        actor(args.actor),
      );
      return { task: brief(on, task.id), pr: merged };
    },
    text: ({ task, pr }, on) =>
      changedText(
        on,
        task,
        pr.alreadyMerged
          ? `PR #${pr.number} (${pr.url}) was merged already, from elsewhere; the task is Done.`
          : `Merged PR #${pr.number} (${pr.url}) into ${pr.base} with a ${pr.method} merge.`,
        { closing: true },
      ),
  }),

  /**
   * Lifts no limit but one (the engine decides whether there is still work, under the user's switches, pause and
   * limits): retrying Review PRs' "rounds used up" notice allows the PR one more review round, and retrying Fix PRs'
   * "gave up" notice gives that budget a fresh start, at most FRESH_BUDGETS_PER_PR times. It doesn't switch Sail on or
   * change what it may do.
   */
  action("tasks retry", {
    run: (args, on) => {
      const { services, actor } = on;
      const taskId = services.tasks.resolveId(args.task);
      const titles = new Map(services.sail.automations().map((a) => [a.key, a.title]));
      const wanted = args.automation?.toLowerCase();
      const isWanted = (key: string) => !wanted || key === wanted || titles.get(key)?.toLowerCase() === wanted;
      const all = services.sail.runsForTask(taskId).filter((r) => !r.dryRun);
      // Retrying one of these spends one of the PR's fresh budgets, so it is never the default pick.
      const isNotice = (r: (typeof all)[number]) =>
        r.automation === SAIL_FIX_PRS && r.dedupeKey.startsWith(FIX_GAVE_UP_KEY_PREFIX);
      const runs = args.freshBudget ? all.filter(isNotice) : all.filter((r) => isWanted(r.automation));
      // A run the same automation has run again since (its next head, its next try) is history: the service refuses it.
      // A notice for a head the PR has moved past grants nothing: the new head's attempts are counted afresh anyway.
      const heads = new Set(
        services.tasks
          .summary(taskId)
          .links.flatMap((l) => (l.kind === "pr" && l.snapshot?.headOid ? [l.snapshot.headOid] : [])),
      );
      const staleHead = (r: (typeof all)[number]) => {
        const what = r.dedupeKey.slice(r.dedupeKey.lastIndexOf(":") + 1);
        return /^[0-9a-f]{40}$/.test(what) && !heads.has(what);
      };
      const retryable = runs.filter((r) => canRetryRun(r, all) && (args.freshBudget ? !staleHead(r) : !isNotice(r)));
      // Retrying one of these allows the PR one more review, which is the user's call: only when nothing else is left.
      const grantsReview = (r: (typeof all)[number]) =>
        r.automation === SAIL_REVIEW_PRS && r.output?.[REVIEW_ROUNDS_USED_UP] === true;
      // The newest notice whose budget still has a fresh start to give; with none, the newest one's refusal says why.
      const target = args.freshBudget
        ? (retryable.find((r) => freshBudgetRefusal(r, all) === null) ?? null)
        : (retryable.find((r) => !grantsReview(r)) ?? retryable[0] ?? null);
      if (!target && args.freshBudget && retryable[0]) {
        throw new AppError("CONFLICT", freshBudgetRefusal(retryable[0], all)!);
      }
      if (!target) {
        // An agent that asks why nothing runs often has no run to retry: the pause is why, so it is said here too.
        const paused = pauseLines(services, services.tasks.summary(taskId).projectId, (key) =>
          args.freshBudget ? key === SAIL_FIX_PRS : isWanted(key),
        )
          .map((line) => `\n${line}`)
          .join("");
        if (args.freshBudget) {
          throw new AppError(
            "NOT_FOUND",
            `Fix PRs hasn't given up on this task's PR, so there is no budget to renew.${paused}`,
          );
        }
        const which = args.automation ? `${args.automation} ` : "";
        const notice = runs.some((r) => isNotice(r) && canRetryRun(r, all))
          ? ` Fix PRs gave up on its PR: ${on.over === "cli" ? "add `--fresh-budget`" : "pass freshBudget: true"} to give it a fresh budget, if what is left is worth it.`
          : "";
        throw new AppError(
          "NOT_FOUND",
          `This task has no failed or skipped ${which}Sail run to retry, so nothing was asked of Sail.${notice}${paused}`,
        );
      }
      const retried = services.sail.retry(target.id, actor(args.actor));
      const title = titles.get(retried.automation) ?? retried.automation;
      const projectId = retried.projectId ?? services.tasks.summary(taskId).projectId;
      const pause = services.sail.autoPausesIn(projectId).find((p) => p.automation === retried.automation);
      return {
        task: brief(on, taskId),
        automation: title,
        summary: target.summary,
        pause: pause ? { reason: pause.reason, ends: pauseEnds(pause) } : null,
      };
    },
    text: ({ task, automation, summary, pause }, on) =>
      changedText(
        on,
        task,
        pause
          ? `Asked ${automation} to try again (${summary}), but nothing happens yet: ${automation} paused itself in this ` +
              `project after failing there. ${pause.ends}. The retry waits until then, so don't ask again. ` +
              `Why it paused: ${pause.reason}`
          : `Asked ${automation} to try again (${summary}). Its next pass acts if there is still work; ` +
              "follow it in the task's Logbook.",
      ),
  }),

  action("tasks stop", {
    prepare: (args, { services }) => ({ task: services.tasks.resolveId(args.task) }),
    ask: (args, on) => {
      const { services } = on;
      const { number, title, status } = brief(on, args.task);
      const hold = services.holds.get(args.task);
      return {
        title: `Stop the agents working on ${number}?`,
        body: "Sail is turned off for the task, so it doesn't start again by itself. Its branch and files stay, uncommitted changes included. Sessions you started yourself are left alone.",
        facts: [
          { label: "Task", value: `${number} ${title}` },
          { label: "Status", value: STATUS_LABELS[status] },
          ...(hold ? [{ label: "On", value: services.fleet.get(hold.machineId).name }] : []),
        ],
        yes: "Stop",
      };
    },
    run: async (args, on): Promise<StoppedTask> => {
      const { services, ctx, actor, over } = on;
      const id = services.tasks.resolveId(args.task);
      // First, so Sail can't start it again between the stop and the user's next word.
      const sailWasOff = services.tasks.summary(id).sail === false;
      if (!sailWasOff) services.tasks.update(id, { sail: false }, actor());
      // Asked even when no machine holds it: Sail may have sent an agent for it to a machine (fleet.md#stopping-a-running-task).
      const hold = services.holds.get(id);
      const machine = hold ? services.fleet.get(hold.machineId).name : null;
      const task = brief(on, id);
      try {
        const { stopped, left } = await ctx.integrations.stopTask(id, `stopped by ${actor()}`);
        return { task: brief(on, id), stopped, left, machine, sailWasOff, failed: null };
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        if (over === "cli") {
          throw new AppError(error.code, `${sentence(error.message)}. ${sailOffText({ task, sailWasOff })}`);
        }
        return { task, stopped: [], left: [], machine, sailWasOff, failed: sentence(error.message) };
      }
    },
    text: (data) => {
      const { task, stopped, left, machine, failed } = data;
      const sail = sailOffText(data);
      if (failed) return `${failed}. ${sail}`;
      const on = machine ? ` on ${machine}` : "";
      const where = `Its work stays on ${machine ?? "the machine it ran on"}, in the worktrees made for it, uncommitted changes included.`;
      return [
        stopped.length > 0
          ? `Stopped${on} for ${task.number} ${task.title}: ${stopped.join("; ")}.`
          : `Nothing was running ${task.number} ${task.title}${on}.`,
        ...(left.length > 0 ? [`Left running: ${left.join("; ")}.`] : []),
        sail,
        ...(stopped.length > 0 || machine ? [where] : []),
      ].join(" ");
    },
    // It failed, and turned Sail off all the same: both are said.
    toolResult: (data) => (data.failed ? errorResult(`${data.failed}. ${sailOffText(data)}`) : null),
  }),

  action("tasks approve", {
    prepare: ({ tasks, task, version }, { services, over }): ApproveArgs => {
      if (over === "mcp") {
        if (tasks ? task || version : !task || !version) {
          throw new AppError("VALIDATION", "Pass either tasks, each with its version, or one task with its version");
        }
        return { yeses: (tasks as ApproveArgs["yeses"] | undefined) ?? [{ task: task!, version: version! }] };
      }
      // The yes is for the tasks as they are now: one that changes while it waits is refused then.
      const named = (tasks ?? []).map((one) => services.tasks.resolveId(typeof one === "string" ? one : one.task));
      if (named.length === 0) throw new AppError("VALIDATION", "Say which tasks, by their numbers");
      const all = [...new Set(named)].map((id) => services.tasks.summary(id));
      const [waiting, others] = [all.filter((t) => t.gate?.version), all.filter((t) => !t.gate?.version)];
      if (others.length > 0) {
        const none = `${others.map(taskLabel).join(", ")} ${others.length === 1 ? "doesn't" : "don't"} wait for approval`;
        throw new AppError(
          "CONFLICT",
          waiting.length > 0 ? `${none}. Name only the ones that do: ${waiting.map(taskLabel).join(", ")}` : none,
        );
      }
      return { yeses: waiting.map((t) => ({ task: t.id, version: t.gate!.version!, label: taskLabel(t) })) };
    },
    ask: ({ yeses }, { services }) => {
      const tasks = yeses.map((yes) => services.tasks.summary(yes.task));
      const [only, ...others] = tasks;
      const itself = tasks.some((t) => mergesUnasked(t) !== null);
      return {
        title: others.length > 0 ? `Approve ${tasks.length} tasks?` : `Approve ${taskLabel(only!)}?`,
        body:
          "Agents may work on them then, on your machines. Read what they say first: a task's text is what its agent is told." +
          (itself ? " Where it says so, the pull request may merge without you." : ""),
        facts: tasks.map((t) => ({
          label: taskLabel(t),
          value: [
            t.title,
            t.gate?.origin ? `from ${originText(t.gate.origin)}` : null,
            MERGES[mergesUnasked(t) ?? "asks"],
          ]
            .filter(Boolean)
            .join("; "),
        })),
        yes: others.length > 0 ? `Approve ${tasks.length} tasks` : "Approve",
      };
    },
    run: ({ yeses }: ApproveArgs, on): { answers: ApproveAnswer[] } => {
      const { services, passedOn, actor } = on;
      const given = services.approvals.approveAll(yeses, passedOn && passedOnFrom(actor(), passedOn.client));
      const [only] = given;
      if (given.length === 1 && only && "refused" in only) throw only.refused;
      const answers = given.map((answer, i): ApproveAnswer => {
        const ref = yeses[i]!.label ?? answer.ref;
        return "refused" in answer
          ? { ref, task: null, given: false, refused: { code: answer.refused.code, message: answer.refused.message } }
          : { ref, task: brief(on, answer.task.id), given: answer.given, refused: null };
      });
      // A command that did nothing failed. A tool says so in its result (`toolResult`).
      if (on.over === "cli" && answers.every((a) => a.refused)) {
        throw new AppError(answers[0]!.refused!.code, approvedAnswer({ answers }, on));
      }
      return { answers };
    },
    text: approvedAnswer,
    // An error only when none was approved.
    toolResult: (data, on) => (data.answers.some((a) => a.task) ? null : errorResult(approvedAnswer(data, on))),
  }),
];
