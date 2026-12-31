import {
  defaultHandoffMode,
  describeEpicRollup,
  STATUS_LABELS,
  taskLabel,
  type Project,
  type TaskDetail,
  type TaskSummary,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { deliveryLine, projectLabel, renderEpicChildren, renderTaskGroups, statusLabel } from "../../mcp/format.ts";
import {
  agentsMayStart,
  callerMachine,
  childLogbook,
  epicDeliveryHint,
  findProject,
  hasProjectRef,
  machineScoped,
  newProjectNotice,
  NOT_LET,
  projectRef,
  requireProjectRef,
  safeProject,
  startRefusal,
  threadCallerRefusal,
} from "../../mcp/shared.ts";
import { pauseLines } from "../../sail/pauseText.ts";
import { columns, lines } from "../text.ts";
import { action, type CommandOn } from "../types.ts";
import { brief, changedText, taskUrl } from "./brief.ts";
import { linkInputs, notesText, requireProject } from "./newTask.ts";
import { assertDeliveryBranch } from "./taskChanges.ts";

/**
 * What start_task_thread would do now for each of the epic's tasks left to start, from the check the tool itself
 * makes (integrations.launchWhere): where a T3 Code thread would start, where only a CLI session would, and why the
 * rest can't start now.
 */
function startLine(epic: TaskDetail, on: CommandOn): string {
  const { services, ctx } = on;
  const otherwise = "Start the rest as subagents or with prompts for the user.";
  if (!agentsMayStart(on)) return `Starting tasks: start_task_thread isn't available. ${NOT_LET}. ${otherwise}`;
  const open = epic.children.filter((t) => t.status !== "done" && !t.manual && !t.archivedAt);
  if (open.length === 0) return "Starting tasks: none left to start.";
  const t3 = new Map<string, string[]>();
  const session = new Map<string, string[]>();
  const refused: string[] = [];
  const where = (taskId: string, via: "t3" | "session") => {
    try {
      const machine = ctx.integrations.launchWhere(taskId, via);
      // As start_task_thread refuses this caller there (M3).
      const callerRefused = ctx.config.role === "cortex" ? threadCallerRefusal(on.fromRun, machine) : null;
      return callerRefused ? { why: callerRefused } : { machine };
    } catch (error) {
      return { why: error instanceof Error ? error.message.replace(/[.\s]+$/, "") : String(error) };
    }
  };
  const add = (into: Map<string, string[]>, name: string, label: string) =>
    into.set(name, [...(into.get(name) ?? []), label]);
  for (const task of open) {
    const label = taskLabel(task);
    const before = startRefusal(services, task, defaultHandoffMode(task));
    if (before) {
      refused.push(`${label}: ${before.message.replace(/[.\s]+$/, "")}`);
      continue;
    }
    const thread = where(task.id, "t3");
    if ("machine" in thread) {
      add(t3, thread.machine?.name ?? "this machine", label);
      continue;
    }
    const cli = where(task.id, "session");
    if ("machine" in cli) add(session, `${cli.machine?.name ?? "this machine"} (${thread.why})`, label);
    else refused.push(`${label}: ${thread.why}`);
  }
  const onEach = (groups: Map<string, string[]>) =>
    [...groups].map(([name, labels]) => `${labels.join(", ")} on ${name}`).join("; ");
  const parts = [
    t3.size ? `T3 Code is available for ${onEach(t3)}.` : "",
    session.size ? `Only a CLI session (via: "session") for ${onEach(session)}.` : "",
    refused.length ? `Can't start now: ${refused.join("; ")}. ${otherwise}` : "",
  ];
  return `Starting tasks (start_task_thread): ${parts.filter(Boolean).join(" ")}`;
}

export const epicActions = [
  action("epics list", {
    run: (args, on): { epics: TaskSummary[]; projects: Record<string, string> } => {
      const { services } = on;
      const project = hasProjectRef(args) ? findProject(services, args, callerMachine(on)) : null;
      if (hasProjectRef(args) && !project) throw new AppError("NOT_FOUND", "The board has no such project");
      const epics = services.tasks
        .summaries(project ? { projectId: project.id } : {})
        .filter((t) => t.kind === "epic" && (args.all || t.status !== "done"));
      const titles = new Map(services.projects.list({ includeArchived: true }).map((p) => [p.id, p.title]));
      return {
        epics,
        projects: Object.fromEntries(epics.map((e) => [e.projectId, titles.get(e.projectId) ?? "unknown project"])),
      };
    },
    text: ({ epics, projects }) =>
      epics.length === 0
        ? "No epics."
        : columns(
            epics.map((e) => [
              taskLabel(e),
              projects[e.projectId]!,
              STATUS_LABELS[e.status],
              e.rollup ? describeEpicRollup(e.rollup) : "",
              e.title,
            ]),
          ),
  }),

  action("epics show", {
    run: ({ task: ref }, { services, ctx, onlyMachine, over }) => {
      const [epic] = machineScoped(services, [services.tasks.detail(services.tasks.resolveId(ref))], onlyMachine) as [
        TaskDetail,
      ];
      if (epic.kind !== "epic") {
        const [overview, show] =
          over === "cli" ? ["use `epics show`", "`tasks show`"] : ["call epic_overview", "get_task"];
        throw new AppError(
          "VALIDATION",
          epic.parent
            ? `${taskLabel(epic)} is a task in epic ${taskLabel(epic.parent)}; ${overview} on that`
            : `${taskLabel(epic)} is a task, not an epic; use ${show}`,
        );
      }
      return { epic, project: safeProject(services, epic.projectId) ?? null, url: taskUrl(ctx, taskLabel(epic)) };
    },
    text: ({ epic, project, url }, on) => {
      const { services, ctx } = on;
      const heading = `Epic ${taskLabel(epic)} ${epic.title} [${statusLabel(epic.status)}]  ·  ${projectLabel(project ?? undefined)}`;
      const usual = `Delivery: pull requests to ${epic.projectTargetBranch ?? "the default branch"}, which the user merges`;
      const pauses = pauseLines(services, epic.projectId);
      if (on.over === "cli") {
        return lines(
          heading,
          deliveryLine(epic) ?? usual.replace("the user merges", "you merge"),
          ...pauses,
          epic.rollup && describeEpicRollup(epic.rollup),
          "",
          epic.children.length > 0 ? renderTaskGroups(epic.children) : "It has no tasks yet.",
          "",
          url,
        );
      }
      const t3 = project ? startLine(epic, on) : "Starting tasks: its project is missing.";
      const own = "A task with a target branch of its own (its Target line) goes there instead.";
      const delivery = `${deliveryLine(epic) ?? usual}. ${own}`;
      const hint = epicDeliveryHint(ctx, epic.id);
      const ask = hint ? `\n\nEpic delivery not chosen:\n- ${hint}` : "";
      const children = renderEpicChildren(epic, childLogbook(services, epic, on.onlyMachine), services.settings.get());
      return `${[heading, delivery, t3, ...pauses].join("\n")}\n\n${children}${ask}`;
    },
  }),

  action("epics create", {
    run: async (args, on) => {
      const { services, ctx, actor } = on;
      if (on.over === "cli") requireProject(args, on, { general: false });
      requireProjectRef(args);
      assertDeliveryBranch(args);
      const { project, created } = services.projects.resolveOrCreate(projectRef(args, callerMachine(on)));
      // Check every task first, so a bad reference doesn't leave a half-filled epic behind.
      const children = (args.tasks ?? []).map((ref) => services.tasks.summary(services.tasks.resolveId(ref)));
      for (const child of children) {
        if (child.kind === "epic") throw new AppError("VALIDATION", `${taskLabel(child)} is an epic; epics don't nest`);
        if (child.projectId !== project.id) {
          throw new AppError(
            "VALIDATION",
            `${taskLabel(child)} is in another project; an epic's tasks share its project`,
          );
        }
        if (child.parent) {
          const next =
            on.over === "cli"
              ? "To move it, use `tasks edit --epic` once this one is made"
              : "To move it, call update_task(task, epic) after creating this epic.";
          throw new AppError(
            "VALIDATION",
            `${taskLabel(child)} is already in epic ${taskLabel(child.parent)}. ${next}`,
          );
        }
      }
      const { links, notes } = await linkInputs(on, args);
      const epic = services.tasks.createEpic(
        {
          projectId: project.id,
          title: args.title,
          ...(args.description ? { description: args.description } : {}),
          ...(links.length ? { links } : {}),
          ...(args.labels?.length ? { labels: args.labels } : {}),
        },
        children.map((c) => c.id),
        actor(args.actor),
      );
      let deliveryRefused: string | null = null;
      if (args.delivery) {
        try {
          await ctx.integrations.setEpicDelivery(epic.id, args.delivery, actor(args.actor), {
            branch: args.deliveryBranch,
          });
        } catch (error) {
          // The epic exists either way; say why its delivery didn't change rather than fail the whole call.
          deliveryRefused = error instanceof AppError ? error.message : String(error);
        }
      }
      return {
        task: brief(on, epic.id),
        project: project satisfies Project,
        newProject: created,
        tasks: children.map((c) => taskLabel(c)),
        notes,
        deliveryRefused,
      };
    },
    text: ({ task, project, newProject, tasks, notes, deliveryRefused }, on) => {
      const added = tasks.length ? ` with ${tasks.join(", ")}` : "";
      const refused = deliveryRefused ? ` Its delivery wasn't set: ${deliveryRefused}` : "";
      const headline = `Created epic ${task.number} in ${project.title}${added}.${notesText(notes)}${refused}`;
      if (on.over === "cli") {
        return lines(newProject && `Made the project ${project.title} for it.`, headline, task.url);
      }
      return changedText(on, task, `${newProjectNotice(project, newProject, "this epic")}${headline}`, {
        deliveryHint: true,
      });
    },
  }),
];
