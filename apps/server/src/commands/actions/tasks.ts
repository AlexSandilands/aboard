import {
  attachmentToken,
  MACHINE_IMAGE_PREFIX,
  taskLabel,
  type TaskAttachment,
  type TaskDetail,
  type StepStatus,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { harnessOfClient, renderTaskDetail } from "../../mcp/format.ts";
import { machineLine } from "../../mcp/machineNames.ts";
import {
  boardUrl,
  boardWhere,
  canApprove,
  childLogbook,
  codeBranchOf,
  machineScoped,
  offersTaskImage,
  safeProject,
  taskResultText,
} from "../../mcp/shared.ts";
import { openRoundPointer } from "../../mcp/reviewRound.ts";
import { fixPrsTrustedBots } from "../../sail/automations/fixPrs.ts";
import { pauseLines } from "../../sail/pauseText.ts";
import { toType } from "../text.ts";
import { action, type CommandOn } from "../types.ts";

interface ShownTask {
  task: TaskDetail;
  /** Those in its text and on its steps, by the ids `tasks image` takes. */
  images: Array<Pick<TaskAttachment, "id" | "filename" | "mime" | "size">>;
  /** Its page, for a browser. */
  url: string;
  logbook: number;
}

/**
 * The task as an agent reads it, with what it is to do next; the CLI's leaves out what only names a tool. The reviewer
 * reads the task through get_task too, so the line about an open round must not tell it to start a reviewer itself: it
 * only says who does what. The full loop instructions come from move_task and start_review.
 */
function taskText({ task, logbook }: ShownTask, on: CommandOn): string {
  const { services, ctx, passedOn } = on;
  const images = services.attachments.forTask(task.id);
  const where = machineLine(ctx, task);
  const notStarting = ctx.integrations.whyNotStarting(task.id);
  const detail = renderTaskDetail(task, safeProject(services, task.projectId), {
    logbook,
    // For a machine's agent, which can't sign in here: names the machine fetches each by and puts its file's
    // path in place of (ADR 0042).
    images: passedOn ? images.map((image) => ({ ...image, path: `${MACHINE_IMAGE_PREFIX}${image.id}` })) : images,
    // A terminal's key opens commands and nothing else, so it is told of no address.
    ...(on.over === "cli"
      ? {
          imageCommand: toType(on, `tasks image ${taskLabel(task).slice(1)} <id>`),
          inTerminal: { approve: toType(on, `tasks approve ${taskLabel(task).slice(1)}`) },
        }
      : passedOn
        ? {}
        : { imagesUrl: `${boardUrl(ctx)}/api/attachments` }),
    ticketSystems: services.settings.get().ticketSystems,
    trustedBots: fixPrsTrustedBots(services, task),
    modelSettings: services.settings.get(),
    codeBranch: codeBranchOf(services, task),
    canApprove: canApprove(passedOn),
    sailPauses: pauseLines(services, task.projectId),
    boardLine: boardWhere(on),
    machineLine: where,
    // The line above says what the machine waits for.
    notStarting: where && notStarting?.about === "machine" ? null : notStarting,
    // Only an agent on a machine has a session or thread the board can open there.
    selfLinkHints: Boolean(passedOn),
    ...(task.kind === "epic" ? { childLogbook: childLogbook(services, task, on.onlyMachine) } : {}),
    ...(on.over === "mcp"
      ? {
          labelsInUse: services.labels.usage(),
          // The call reaches Cortex as the machine's, so the agent's client is the one its runner read.
          sessionHarness: harnessOfClient(passedOn?.client),
          progress: { now: Date.now() },
          pickHint: true,
          notStartingHelp: true,
          working: true,
          autoReview: services.reviews.effectiveAutoReview(task.id),
          imageTool: offersTaskImage(on),
        }
      : {}),
  });
  const pointer = on.over === "mcp" ? openRoundPointer(task) : null;
  return pointer ? `${detail}\n\n${pointer}` : detail;
}

/**
 * The images a step is given by path, stored for the task. The paths are where the caller is, which read the files and
 * sent them along (ADR 0042); a path it didn't send is refused.
 */
function storeImages(on: CommandOn, taskId: string, paths: readonly string[]): TaskAttachment[] {
  const { services, files, passedOn } = on;
  if (!files) return services.attachments.uploadFromPaths(taskId, paths);
  const sent = paths.map((path) => {
    const file = files.find((f) => f.path === path);
    if (!file) {
      const where = passedOn ? ` on ${passedOn.name}` : "";
      throw new AppError("VALIDATION", `Can't read ${path}${where}: it didn't come with the call`);
    }
    return { filename: file.filename, mime: file.mime, bytes: file.bytes };
  });
  return services.attachments.uploadFiles(taskId, sent);
}

interface UpdatedStep {
  task: { id: string; number: string; title: string; status: string; progress: { done: number; total: number } };
  /** As it was named. */
  step: string;
  status: StepStatus | null;
  attached: number;
  /** The step the task is on now, `2.4 Write the guide`; null when all are done. */
  current: string | null;
}

export const taskActions = [
  action("tasks show", {
    run: (args, { ctx, services, onlyMachine }): ShownTask => {
      const [task] = machineScoped(
        services,
        [services.tasks.detail(services.tasks.resolveId(args.task))],
        onlyMachine,
      ) as [TaskDetail];
      const url = `${boardUrl(ctx)}/?task=${encodeURIComponent(taskLabel(task).slice(1))}`;
      const images = services.attachments
        .forTask(task.id)
        .map(({ id, filename, mime, size }) => ({ id, filename, mime, size }));
      return { task, images, url, logbook: args.logbook ?? 10 };
    },
    text: taskText,
  }),

  action("step", {
    run: (args, on): UpdatedStep => {
      const { services, actor } = on;
      const id = services.tasks.resolveId(args.task);
      const stepId = services.plans.resolveStepId(id, args.step);
      const captions = args.captions ?? [];
      if (captions.length > (args.images?.length ?? 0)) {
        throw new AppError(
          "VALIDATION",
          `${captions.length} caption(s) for ${args.images?.length ?? 0} image(s): pass one caption per image, in the same order`,
        );
      }
      // Stored before the step changes, and all-or-nothing: a bad path fails here and leaves the step as it was.
      const images = args.images?.length ? storeImages(on, id, args.images) : [];
      const appendNotes = [
        args.appendNotes,
        ...images.map((a, i) => attachmentToken(a.id, captions[i]?.trim() || a.filename)),
      ]
        .filter(Boolean)
        .join("\n\n");
      try {
        services.plans.updateStep(
          stepId,
          {
            ...(args.status ? { status: args.status } : {}),
            ...(args.title ? { title: args.title } : {}),
            ...(args.notes !== undefined ? { notes: args.notes === "" ? null : args.notes } : {}),
            ...(appendNotes ? { appendNotes } : {}),
          },
          actor(args.actor),
        );
      } catch (error) {
        // The images were stored ahead of the step: without a token in any notes they would be orphans.
        services.attachments.discard(images.map((a) => a.id));
        throw error;
      }
      const task = services.tasks.summary(id);
      const now = task.currentStep;
      return {
        task: { id, number: taskLabel(task), title: task.title, status: task.status, progress: task.progress },
        step: args.step,
        status: args.status ?? null,
        attached: images.length,
        current: now ? `${now.index} ${now.title}` : null,
      };
    },
    text: ({ task, step, status, attached, current }, on) => {
      const headline =
        `Step ${step} updated${status ? ` to ${status}` : ""}.` +
        (attached ? ` Attached ${attached} image(s) to the task.` : "");
      if (on.over === "mcp") return taskResultText(on.ctx, task.id, headline, { passedOn: on.passedOn });
      const { done, total } = task.progress;
      return `${headline}\n${task.number} ${task.title}: ${done} of ${total} steps done${current ? `, now on ${current}` : ""}.`;
    },
  }),
];
