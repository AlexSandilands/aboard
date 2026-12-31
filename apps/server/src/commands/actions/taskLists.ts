import {
  defaultHandoffMode,
  formatBytes,
  handoffModeError,
  offSkillText,
  planningSessionLabel,
  planTasksPrompt,
  suggestedModelLine,
  taskHandoffPrompt,
  taskLabel,
  withBoardNote,
  type HandoffMode,
  type Project,
  type TaskSummary,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { projectLabel, renderTaskGroups } from "../../mcp/format.ts";
import { renderLogbook } from "../../mcp/logbookFormat.ts";
import {
  askedMode,
  boardUrl,
  callerMachine,
  codeBranchOf,
  findProject,
  hasProjectRef,
  machineScoped,
  projectRefText,
} from "../../mcp/shared.ts";
import type { BoardLogbook } from "../../services/logbook.ts";
import { planSkillFor, tasksToPlan } from "../../services/planning.ts";
import { commandWord } from "../text.ts";
import { action } from "../types.ts";

const HOUR_MS = 3_600_000;

/** A time for the Logbook: "7d" or "36h" before now, or an ISO date or time (UTC unless it has an offset). */
function parseLogbookTime(text: string, field: string, now: number): Date {
  const relative = /^(\d+)\s*([hd])$/i.exec(text.trim());
  if (relative) {
    const unit = relative[2]!.toLowerCase() === "d" ? 24 * HOUR_MS : HOUR_MS;
    return new Date(now - Number(relative[1]) * unit);
  }
  // A time without an offset would be read as the server's local time; the report says UTC.
  const bare = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d(:\d\d(\.\d+)?)?)$/i.exec(text.trim());
  const iso = /^\d{4}-\d\d-\d\d(T\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)?)?$/i.test(text.trim());
  // Only ISO forms: the parser would take "7" for a year, and "2026/10/12" for local time.
  const at = new Date(bare ? `${bare[1]}T${bare[2]}Z` : iso ? text.trim() : Number.NaN);
  if (Number.isNaN(at.getTime())) {
    throw new AppError(
      "VALIDATION",
      `${field} must be an ISO date or time, or how long ago ("24h", "7d"), not "${text}"`,
    );
  }
  return at;
}

interface ListedTasks {
  tasks: TaskSummary[];
  /** How many more there are than the limit let through. */
  more: number;
  /** The projects they are in, by id. */
  projects: Record<string, Project>;
  /** The one project that was asked for; null for all of them. */
  project: string | null;
  /** What was asked for, when the board has no such project yet. */
  unknownProject: string | null;
}

interface TaskImage {
  task: { id: string; number: string };
  image: { id: string; filename: string; mime: string; size: number };
  /** The file itself, in base64. */
  file: { filename: string; mime: string; data: string };
}

interface Prompt {
  /** What it does: "Work prompt for #42". */
  what: string;
  /** The prompt, as it is to be passed on. */
  prompt: string;
  /** For whoever starts a subagent with it: the model to start it on. */
  model: string | null;
}

export const taskReadingActions = [
  action("tasks list", {
    run: (args, on): ListedTasks => {
      const { services, onlyMachine } = on;
      let project: string | null = null;
      if (hasProjectRef(args)) {
        const found = findProject(services, args, callerMachine(on));
        if (!found) return { tasks: [], more: 0, projects: {}, project, unknownProject: projectRefText(args) };
        project = found.id;
      }
      const all = services.tasks.summaries({
        ...(project ? { projectId: project } : {}),
        ...(args.status ? { status: args.status } : {}),
        ...(args.query ? { query: args.query } : {}),
        ...(args.labels?.length ? { labels: args.labels } : {}),
        ...(args.attentionOnly ? { attentionOnly: true } : {}),
        ...(args.includeArchived ? { includeArchived: true } : {}),
        ...(args.epic ? { epicId: services.tasks.resolveId(args.epic) } : {}),
      });
      // attentionOnly matched every flag; a run limited to one machine's runs doesn't see the others' Sail flags.
      const found = machineScoped(services, all, onlyMachine).filter(
        (t) => !args.attentionOnly || t.attention.length > 0,
      );
      const tasks = found.slice(0, args.limit ?? 100);
      const known = new Map(services.projects.list({ includeArchived: true }).map((p) => [p.id, p]));
      const projects = Object.fromEntries(
        [...new Set(tasks.map((t) => t.projectId))].flatMap((id) => (known.has(id) ? [[id, known.get(id)!]] : [])),
      );
      return { tasks, more: found.length - tasks.length, projects, project, unknownProject: null };
    },
    text: ({ tasks, more, projects, project, unknownProject }) => {
      if (unknownProject !== null) return `No tasks yet for ${unknownProject}.`;
      if (tasks.length === 0) return "No matching tasks.";
      const lines = project
        ? [renderTaskGroups(tasks)]
        : [...new Set(tasks.map((t) => t.projectId))].flatMap((id) => [
            `${projectLabel(projects[id])}:`,
            renderTaskGroups(
              tasks.filter((t) => t.projectId === id),
              "  ",
            ),
          ]);
      if (more > 0) lines.push(`(${more} more — narrow the filter or raise limit)`);
      return lines.join("\n");
    },
  }),

  action("tasks logbook", {
    run: (args, on): { logbook: BoardLogbook | null; unknownProject: string | null } => {
      const { services, onlyMachine } = on;
      const now = Date.now();
      const from = parseLogbookTime(args.since, "since", now);
      // The end isn't part of the period: without the millisecond more, what was done in this one would be missing.
      const to = args.until ? parseLogbookTime(args.until, "until", now) : new Date(now + 1);
      if (from >= to) throw new AppError("VALIDATION", "since must be before until");
      let projectId: string | undefined;
      if (hasProjectRef(args)) {
        const project = findProject(services, args, callerMachine(on));
        if (!project) return { logbook: null, unknownProject: projectRefText(args) };
        projectId = project.id;
      }
      return { logbook: services.logbook.between(from, to, projectId, onlyMachine), unknownProject: null };
    },
    text: ({ logbook, unknownProject }, on) =>
      logbook
        ? renderLogbook(logbook, commandWord(on, "tasks show"))
        : `No Logbook for ${unknownProject}: no such project.`,
  }),

  action("tasks image", {
    run: async (args, { services, ctx }): Promise<TaskImage> => {
      const id = services.tasks.resolveId(args.task);
      const images = services.attachments.forTask(id);
      const number = taskLabel(services.tasks.summary(id));
      // Another task's image is answered as one that doesn't exist: nothing says that it does.
      const image = images.find((i) => i.id === args.image);
      if (!image) {
        const has = images.map((i) => `${i.id} (${i.filename})`).join(", ");
        throw new AppError(
          "NOT_FOUND",
          `${number} has no image ${args.image}. ${has ? `Its images: ${has}.` : "It has no images."}`,
        );
      }
      await ctx.integrations.bringImage(image.id);
      if (services.attachments.lacksFile(image.id)) {
        // Gone, or still in the bucket this server was brought back from: a failed fetch is only logged.
        throw new AppError(
          "NOT_FOUND",
          `The file of ${image.filename} on ${number} isn't on the server right now. If its board was just restored, it may still be on its way: try again later.`,
        );
      }
      const { filename, mime, size } = image;
      const data = services.attachments.read(image.id).bytes.toString("base64");
      return { task: { id, number }, image: { id: image.id, filename, mime, size }, file: { filename, mime, data } };
    },
    text: ({ task, image }) => `${image.filename} on ${task.number} (${formatBytes(image.size)})`,
    toolResult: ({ task, image, file }) => ({
      content: [
        { type: "text", text: `${image.filename} on ${task.number} (${formatBytes(image.size)})` },
        { type: "image", data: file.data, mimeType: file.mime },
      ],
    }),
  }),

  action("tasks prompt", {
    run: (args, { services, ctx, over }): Prompt => {
      const passedOn = (prompt: string) => withBoardNote(prompt, ctx.server?.ref() ?? null);
      if (args.tasks) {
        if (args.task) {
          throw new AppError(
            "VALIDATION",
            over === "cli" ? "Name the tasks to plan with --plan alone" : "Pass task or tasks, not both",
          );
        }
        if ((args.mode && args.mode !== "plan") || args.subagent) {
          throw new AppError("VALIDATION", "Several tasks get only a planning prompt: mode plan, not for a subagent");
        }
        const projectId = services.tasks.summary(services.tasks.resolveId(args.tasks[0]!)).projectId;
        const tasks = tasksToPlan(services, projectId, args.tasks);
        const skill = planSkillFor(services, projectId);
        const prompt = planTasksPrompt({
          project: services.projects.get(projectId),
          tasks,
          skill,
          depth: args.planDepth,
          skillText: offSkillText(skill, services.skills.list()),
          boardUrl: boardUrl(ctx),
        });
        const which = planningSessionLabel(tasks).replace(/^Planning /, "");
        return {
          what: `${args.planDepth === "quick" ? "Quick plan" : "Plan"} prompt for ${which}`,
          prompt: passedOn(prompt),
          model: null,
        };
      }
      if (!args.task) {
        throw new AppError(
          "VALIDATION",
          over === "cli"
            ? "Say which task, or name several to plan with --plan"
            : "Pass task, or tasks to plan several at once",
        );
      }
      const task = services.tasks.summary(services.tasks.resolveId(args.task));
      const subagent = args.subagent ?? false;
      // A subagent only ever gets a work prompt; its orchestrator plans the task first.
      const mode: HandoffMode = askedMode(args) ?? (subagent ? "work" : defaultHandoffMode(task));
      const problem = handoffModeError(task, mode, subagent);
      if (problem) throw new AppError("VALIDATION", problem);
      const { modelTiers, modelProfiles } = services.settings.get();
      const prompt = taskHandoffPrompt({
        task,
        boardUrl: boardUrl(ctx),
        mode,
        planDepth: args.planDepth,
        subagent,
        modelTiers,
        modelProfiles,
        codeBranch: mode === "followup" ? codeBranchOf(services, task) : null,
      });
      const name =
        args.planDepth === "quick"
          ? "Quick plan"
          : mode === "followup"
            ? "Follow-up"
            : `${mode[0]!.toUpperCase()}${mode.slice(1)}`;
      return {
        what: `${name} prompt for ${taskLabel(task)}${subagent ? ", for a subagent" : ""}`,
        prompt: passedOn(prompt),
        // A subagent can't switch its own model, so the suggestion goes to the orchestrator that starts it.
        model: subagent
          ? suggestedModelLine(
              task,
              modelTiers,
              "Start the subagent on that model if you can choose one.",
              modelProfiles,
            )
          : null,
      };
    },
    // In a terminal it is piped or copied, so it stands alone there.
    text: ({ what, prompt, model }, { over }) =>
      over === "cli" ? prompt : `${what}. Pass it on as it is:\n---\n${prompt}\n---${model ? `\n\n${model}` : ""}`,
  }),
];
