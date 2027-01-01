import {
  CloseTaskInput,
  hasPickStep,
  isAtPick,
  isMockupLink,
  PICK_STEP,
  pickIsMade,
  taskLabel,
  webAddressesIn,
  type TaskDetail,
  type TaskStatus,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { missingScreenshotsWarning, resolutionText, socialBreakHint, statusLabel } from "../../mcp/format.ts";
import { machineArgs, machineHint } from "../../mcp/machineNames.ts";
import { openRoundInstructions } from "../../mcp/reviewRound.ts";
import {
  callerMachine,
  checkValue,
  hasProjectRef,
  isConnector,
  newProjectNotice,
  operationModelsValue,
  planFromArgs,
  projectRef,
  prReviewersValue,
  reviewModelValue,
  sailValue,
} from "../../mcp/shared.ts";
import { action, type CommandOn } from "../types.ts";
import { brief, changedText, type TaskBrief } from "./brief.ts";
import { makeTask, needsApprovalNote, notesText, requireProject, suggestedModelOf, type MadeTask } from "./newTask.ts";

/**
 * After a request on a Mockup first task: at the user's pick, the mockups the task's links have, which the request may
 * have added to; before it, that the addresses in the message weren't added.
 */
function mockupsLine(task: TaskDetail, message: string): string {
  if (isAtPick(task)) {
    // The newest first, as the panel lists them.
    const mockups = task.links.filter(isMockupLink).toReversed();
    return `\nMockups in the task's links: ${mockups.map((link) => `${link.label} ${link.url}`).join(", ")}`;
  }
  if (!task.mockupFirst || task.status !== "in_progress" || pickIsMade(task)) return "";
  if (webAddressesIn(message).length === 0) return "";
  const has = hasPickStep(task);
  return (
    `\nNothing was added to the task's links, as its plan ${has ? "isn't at" : "doesn't have"} the step "${PICK_STEP}"` +
    `${has ? " yet" : ""}. If this asks for the pick, ${has ? "mark that step" : "add that step with add_steps, mark it"} ` +
    "blocked and call request_attention again."
  );
}

export function assertDeliveryBranch(args: {
  delivery?: string | undefined;
  deliveryBranch?: string | undefined;
}): void {
  if (args.deliveryBranch && args.delivery !== "integration") {
    throw new AppError("VALIDATION", 'deliveryBranch goes with delivery: "integration", on an epic.');
  }
}

/** The machine the caller's agent is on: a move that starts a task starts it there. Null for the owner and their apps. */
function agentsMachine({ passedOn, caller, services }: CommandOn): { id: string; name: string } | null {
  if (passedOn) return { id: passedOn.machineId, name: passedOn.name };
  const { kind, id } = caller.requester;
  if (!caller.agent || kind !== "runner" || !id) return null;
  return { id, name: services.fleet.get(id).name };
}

interface Made extends MadeTask {
  task: TaskBrief;
}

const madeIn = (made: MadeTask, what: string): string =>
  newProjectNotice(made.project as Parameters<typeof newProjectNotice>[0], made.newProject, what);
/** The same for a terminal, which names no tool. */
const madeProjectLine = ({ project, newProject }: MadeTask): string =>
  newProject ? `Made the project ${project.title} for it.\n` : "";

interface MovedTask {
  task: TaskBrief;
  /** The status that was asked for; the task may have gone on to another. */
  to: TaskStatus;
  /** An epic goes nowhere: it was reopened, or its branch marked merged. */
  epic: "reopened" | "merged" | null;
  wasDone: boolean;
  /** The machine that has it since this move, or why it couldn't take it. */
  machine: { name: string; taken: true } | { name: string; taken: false; why: string } | null;
}

/** What moving it did, in a sentence. */
function movedText({ task, to, epic }: MovedTask): string {
  if (epic === "reopened") {
    return `Reopened ${task.number}; its status follows its tasks again, so it is ${statusLabel(task.status)}.`;
  }
  if (epic === "merged") {
    return `Marked ${task.number}'s branch merged into the default branch; the epic is ${statusLabel(task.status)}.`;
  }
  return task.status === to
    ? `Moved ${task.number} to ${statusLabel(task.status)}.`
    : `Moved ${task.number} to ${statusLabel(to)}; its PRs are already merged, so it went on to ${statusLabel(task.status)}.`;
}

export const taskChangingActions = [
  action("tasks add", {
    run: async (args, on): Promise<Made> => {
      requireProject(args, on);
      const made = await makeTask(args, on);
      return { ...made, task: brief(on, made.id) };
    },
    text: (made, on) => {
      const { services, ctx } = on;
      const task = services.tasks.summary(made.id);
      const where = task.parent ? ` in epic ${taskLabel(task.parent)}` : "";
      const added =
        `Added ${made.task.number} "${made.task.title}" to Backlog in ${made.project.title}${where}.` +
        `${needsApprovalNote(task, on)}${notesText(made.notes)}`;
      if (on.over === "cli") return `${madeProjectLine(made)}${added}\n${made.task.url}`;
      const hint = machineHint(ctx, task);
      return `${madeIn(made, "this task")}${added}${hint ? `\n\n${hint}` : ""}`;
    },
  }),

  action("tasks create", {
    run: async (args, on): Promise<Made> => {
      requireProject(args, on);
      const plan = planFromArgs({ ...args, suggestedModel: suggestedModelOf(args) ?? undefined });
      // Before a project is made for it, so a refused call doesn't leave one behind.
      if (!plan && !args.manual) {
        throw new AppError(
          "VALIDATION",
          on.over === "cli"
            ? "A planned task needs its plan: `--file plan.md`, or `--plan` with the text. `tasks add` takes one without"
            : "create_task needs a plan (phases or markdown). Use add_to_backlog for unplanned work.",
        );
      }
      const made = await makeTask(args, on, { plan, ...(args.manual ? { status: "planned" as const } : {}) });
      return { ...made, task: brief(on, made.id) };
    },
    text: (made, on) => {
      const created = `Created task ${made.task.number} in ${made.project.title}.${notesText(made.notes)}`;
      if (on.over === "mcp") {
        return changedText(on, made.task, `${madeIn(made, "this task")}${created}`, { planningHints: true });
      }
      const approval = needsApprovalNote(on.services.tasks.summary(made.id), on);
      return `${madeProjectLine(made)}${changedText(on, made.task, `${created}${approval}`)}\n${made.task.url}`;
    },
  }),

  action("tasks move", {
    run: (args, on): MovedTask => {
      const { services, ctx, actor } = on;
      const id = services.tasks.resolveId(args.task);
      const before = services.tasks.detail(id);
      const move = () =>
        services.tasks.move(
          id,
          {
            status: args.status,
            ...(args.beforeTask ? { beforeId: services.tasks.resolveId(args.beforeTask) } : {}),
            ...(args.afterTask ? { afterId: services.tasks.resolveId(args.afterTask) } : {}),
          },
          actor(args.actor),
        );
      // An agent on a machine works on it there, so the task it starts is that machine's.
      const machine = agentsMachine(on);
      const { moved, taken, refused } = machine
        ? ctx.integrations.fleetSync.moveFrom(id, machine.id, args.status, actor(args.actor), move)
        : { moved: move(), taken: false, refused: null };
      return {
        task: brief(on, id),
        to: args.status,
        epic:
          // Asked for the status it has, an epic is left as it is.
          moved.kind !== "epic" || args.status === before.status
            ? null
            : before.resolution !== null && moved.resolution === null
              ? "reopened"
              : "merged",
        wasDone: before.status === "done",
        // Finished by the same move (its PRs were merged already), it runs nowhere.
        machine:
          !machine || moved.status === "done"
            ? null
            : taken
              ? { name: machine.name, taken }
              : refused
                ? { name: machine.name, taken: false, why: refused.replace(/[.\s]+$/, "") }
                : null,
      };
    },
    text: (data, on) => {
      const { services, passedOn } = on;
      const { task, to, machine } = data;
      const { status } = task;
      const where = !machine
        ? null
        : machine.taken
          ? `${machine.name} has it now: the task runs on the machine you called from.`
          : `The task is on no machine, as ${machine.name} can't take it: ${machine.why}.`;
      // Entering Review with every PR already merged completes the task straight away.
      const moved = movedText(data);
      if (on.over === "cli") {
        const round = status === "review" ? services.tasks.detail(task.id).reviews.at(-1) : undefined;
        const waits =
          round && (round.status === "pending" || round.status === "stalled")
            ? `Review round ${round.round} waits for its reviewer.`
            : null;
        return [moved, where, waits].filter(Boolean).join("\n");
      }
      const review = status === "review" ? openRoundInstructions(services, task.id) : null;
      // The PR was opened before the loop (the old order): it can be reviewed on GitHub while the loop runs.
      const early =
        review && services.tasks.summary(task.id).links.some((l) => l.kind === "pr")
          ? "A pull request is already linked. Finish the local review loop below first, and push every fix to that PR; don't open another. Until the loop ends, Sail holds off its own review of the PR."
          : null;
      // Only the move into Review: the capture is checked before the PR, not on every later move. Only an agent on a
      // machine, whose runner reads the files it attaches; one calling Cortex itself puts them in the PR.
      const screenshots =
        status === "review" && to === "review" && passedOn
          ? missingScreenshotsWarning(services.tasks.detail(task.id))
          : null;
      return changedText(on, task, [moved, where, screenshots, early, review].filter(Boolean).join("\n\n"), {
        closing: data.epic === null && status === "done" && !data.wasDone,
        ...(status === "in_progress" && to === "in_progress"
          ? { working: true, selfLink: `Implementing ${task.number}` }
          : {}),
      });
    },
  }),

  action("tasks close", {
    run: (args, on) => {
      const { services, actor } = on;
      const input = CloseTaskInput.parse({ resolution: args.resolution, byTask: args.byTask });
      const id = services.tasks.resolveId(args.task);
      const byTaskId = input.byTask ? services.tasks.resolveId(input.byTask) : undefined;
      // An epic's open tasks close with it; the answer names them.
      const before = services.tasks.detail(id);
      const open =
        before.kind === "epic" ? before.children.filter((c) => c.status !== "done" && c.archivedAt === null) : [];
      const task = services.tasks.close(
        id,
        { resolution: input.resolution, ...(byTaskId ? { byTaskId } : {}) },
        actor(args.actor),
      );
      return {
        task: brief(on, id),
        as: resolutionText(task) ?? task.resolution,
        resolution: input.resolution,
        closedWithIt: open.map((c) => taskLabel(c)),
      };
    },
    text: ({ task, as, closedWithIt }, on) => {
      const withIt = closedWithIt.length
        ? ` Closed its open tasks with it as won't do: ${closedWithIt.join(", ")}.`
        : "";
      return changedText(on, task, `Closed ${task.number} as ${as}.${withIt}`);
    },
  }),

  action("tasks edit", {
    run: async (args, on) => {
      const { services, ctx, actor } = on;
      const id = services.tasks.resolveId(args.task);
      if (args.delivery !== undefined && services.tasks.summary(id).kind !== "epic") {
        throw new AppError("VALIDATION", "delivery is set on an epic, not on a task: pass the epic.");
      }
      assertDeliveryBranch(args);
      const runOn = machineArgs(ctx, args);
      const moveRef = {
        projectId: args.moveToProjectId,
        workspacePath: args.moveToWorkspacePath,
        repository: args.moveToRepository,
      };
      const projectId = hasProjectRef(moveRef)
        ? services.projects.resolve(projectRef(moveRef, callerMachine(on)), { autoCreate: false }).id
        : undefined;
      if (args.targetBranch) {
        await ctx.integrations.checkTargetBranch(projectId ?? services.tasks.summary(id).projectId, args.targetBranch);
      }
      const suggestedModel = suggestedModelOf(args);
      const settings = services.settings.get();
      services.tasks.update(
        id,
        {
          ...(args.title !== undefined ? { title: args.title } : {}),
          ...(args.description !== undefined ? { description: args.description } : {}),
          ...(args.planContext !== undefined ? { planContext: args.planContext } : {}),
          ...(projectId ? { projectId } : {}),
          ...(args.archived !== undefined ? { archived: args.archived } : {}),
          ...(args.autoReview !== undefined ? { autoReview: args.autoReview } : {}),
          ...(args.reviewModel !== undefined ? { reviewModel: reviewModelValue(args.reviewModel, settings) } : {}),
          ...(args.prReviewers !== undefined ? { prReviewers: prReviewersValue(args.prReviewers, settings) } : {}),
          ...(args.operationModels !== undefined
            ? { operationModels: operationModelsValue(args.operationModels, settings) }
            : {}),
          ...(args.labels !== undefined ? { labels: args.labels ?? [] } : {}),
          ...(suggestedModel !== undefined ? { suggestedModel } : {}),
          ...(args.sail !== undefined ? { sail: sailValue(args.sail) } : {}),
          ...checkValue(args),
          ...(args.priority !== undefined ? { priority: args.priority } : {}),
          ...(args.targetBranch !== undefined ? { targetBranch: args.targetBranch } : {}),
          ...(args.manual !== undefined ? { manual: args.manual } : {}),
          ...(args.dueDate !== undefined ? { dueDate: args.dueDate } : {}),
          ...(args.epic !== undefined ? { epicId: args.epic } : {}),
          ...(args.addBlockedBy?.length ? { addBlockedBy: args.addBlockedBy } : {}),
          ...(args.removeBlockedBy?.length ? { removeBlockedBy: args.removeBlockedBy } : {}),
        },
        actor(args.actor),
        // Only the app the owner talks to passes on their word. Any other caller may be the agent whose work a reviewer
        // asked the user about, in a terminal of theirs too, so what it sets signs nothing off (sail.md#sign-off).
        { usersWord: isConnector() },
      );
      // After the move to another project, whose folder the machine must have. Only saved: a task goes to its machine
      // when it starts, or when the user picks it in the panel.
      if (runOn !== undefined) services.tasks.setRunOn(id, runOn, actor(args.actor));
      // After the other fields, so a refused switch (git, or tasks already started) leaves them saved and says why.
      if (args.delivery !== undefined) {
        await ctx.integrations.setEpicDelivery(id, args.delivery, actor(args.actor), { branch: args.deliveryBranch });
      }
      const { task: _task, actor: _actor, ...changed } = args;
      return { task: brief(on, id), changed: Object.keys(changed) };
    },
    text: ({ task, changed }, on) =>
      changedText(on, task, `Updated ${task.number}.`, {
        // Labels usually arrive after the plan is saved, so this is when a new ui label can ask for the capture step.
        captureHint: changed.includes("labels"),
        pickHint: changed.includes("checkWithUser"),
      }),
  }),

  action("tasks note", {
    run: (args, on) => {
      const { services, actor } = on;
      const id = services.tasks.resolveId(args.task);
      services.tasks.addNote(id, args.text, actor(args.actor));
      return { task: brief(on, id) };
    },
    text: ({ task }, { over, services }) => {
      const added = `Note added to ${task.number}.`;
      // Same gate as the social tools themselves (mcp/server.ts), and only once the work looks finished, so a
      // progress note mid-task isn't told the agent is done.
      if (over === "cli" || !services.settings.get().socialNetwork) return added;
      const { status, progress } = task;
      const finished =
        status === "review" || status === "done" || (progress.total > 0 && progress.done >= progress.total);
      return finished ? `${added}\n\n${socialBreakHint()}` : added;
    },
  }),

  action("tasks attention", {
    run: (args, on) => {
      const { services, actor } = on;
      const id = services.tasks.resolveId(args.task);
      if (args.clear) {
        if (args.message) {
          throw new AppError(
            "VALIDATION",
            on.over === "cli"
              ? "Give either a text or `--clear`, not both"
              : "Pass either message or clear: true, not both.",
          );
        }
        const { cleared } = services.attention.clear(id, actor(args.actor));
        return { task: brief(on, id), message: null, cleared };
      }
      if (!args.message) {
        throw new AppError(
          "VALIDATION",
          on.over === "cli"
            ? "Say what to look at, in quotes, or take the flag off with `--clear`"
            : "Pass a message saying what the user should look at.",
        );
      }
      services.attention.request(id, args.message, actor(args.actor));
      return { task: brief(on, id), message: args.message, cleared: false };
    },
    text: ({ task, message, cleared }, { over, services }) => {
      if (message === null) {
        return cleared
          ? `Cleared the request for attention on ${task.number}.`
          : `${task.number} had no request for attention to clear.`;
      }
      if (over === "cli") return `${task.number} is under Needs attention.`;
      return `Flagged ${task.number} for the user. It shows under Needs attention until dismissed.${mockupsLine(services.tasks.detail(task.id), message)}`;
    },
  }),
];
