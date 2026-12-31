import {
  ANY_MACHINE,
  machineListOf,
  machineListPhrase,
  taskLabel,
  type LabelUsage,
  type Machine,
  type Project,
  type TaskSummary,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { projectLabel, renderTaskGroups, statusLabel, summaryLine } from "../../mcp/format.ts";
import { waitOf } from "../../mcp/machineNames.ts";
import { callerMachine, findProject, hasProjectRef, machineScoped, projectRefText } from "../../mcp/shared.ts";
import { pauseLines } from "../../sail/pauseText.ts";
import { lines } from "../text.ts";
import { action, type CommandOn } from "../types.ts";

const STATUSES = ["backlog", "planned", "in_progress", "review", "done"] as const;

interface OverviewProject {
  project: Project;
  counts: Record<(typeof STATUSES)[number], number>;
  /** Its epics that aren't done. They group tasks rather than being work items, so they are apart from the counts. */
  epics: TaskSummary[];
  /** Automations that paused themselves in it. */
  pauses: string[];
  /** Its tasks that need someone. */
  attention: TaskSummary[];
}

interface Overview {
  projects: OverviewProject[];
  /** The board has no project at all, an archived one either. */
  empty: boolean;
  /** The project that was asked for, with its open tasks; null when none was. `project` is null for one it hasn't. */
  asked: { project: Project | null; named: string; open: TaskSummary[] } | null;
  labels: LabelUsage[];
  /** The environment of the T3 Code on Cortex's own computer; undefined without one. */
  t3?: string | null;
}

/** What a machine is busy with: its agents at work however they run, and the board's tasks it holds. */
interface ListedMachine extends Pick<Machine, "id" | "name" | "note" | "agentsAtWork"> {
  online: boolean;
  /** Why it can't take work now; null when it can. */
  wait: string | null;
  /** Why T3 Code threads can't start there, though other work can; null when they can or nobody uses them. */
  threadsBlocked: string | null;
  isDefault: boolean;
  /** It only takes tasks it was picked for. */
  onlyPicked: boolean;
  holds: TaskSummary[];
}

function machineText(machine: ListedMachine, over: CommandOn["over"]): string {
  const { agentsAtWork: runs } = machine;
  // What runs on a machine that is offline isn't known; the tasks it holds still are.
  const busy = !machine.online
    ? "what runs there is unknown"
    : runs === null
      ? "how busy it is isn't known yet"
      : runs === 0
        ? "nothing running"
        : `${runs} running`;
  const held = machine.holds.map((task) => `${taskLabel(task)} ${task.title} (${statusLabel(task.status)})`);
  const work = `${busy}; ${held.length > 0 ? `holds ${held.join(", ")}` : "holds no task"}`;
  const marks =
    (machine.isDefault ? " (the project's default)" : "") +
    (machine.onlyPicked ? ` (only takes tasks ${over === "cli" ? "you pick" : "the user picks"} it for)` : "");
  return (
    `- ${machine.name}${marks}: ${machine.online ? "online" : "offline"}, ` +
    `${machine.wait === null ? "ready" : `not ready: ${machine.wait}`}; ${work}` +
    (machine.wait === null && machine.threadsBlocked
      ? `. T3 Code threads can't start there: ${machine.threadsBlocked}`
      : "") +
    (machine.note ? `. Note: ${machine.note}` : "")
  );
}

export const lookActions = [
  action("overview", {
    run: (args, on): Overview => {
      const { services, onlyMachine } = on;
      const snapshot = services.board.snapshot();
      const active = machineScoped(
        services,
        snapshot.tasks.filter((t) => !t.archivedAt),
        onlyMachine,
      );
      const projects = snapshot.projects
        .filter((p) => !p.archivedAt)
        .map((project): OverviewProject => {
          const inProject = active.filter((t) => t.projectId === project.id);
          const tasks = inProject.filter((t) => t.kind !== "epic");
          return {
            project,
            counts: Object.fromEntries(
              STATUSES.map((s) => [s, tasks.filter((t) => t.status === s).length]),
            ) as OverviewProject["counts"],
            epics: inProject.filter((t) => t.kind === "epic" && t.status !== "done"),
            pauses: pauseLines(services, project.id),
            attention: tasks.filter((task) => task.attention.length > 0),
          };
        });
      const project = hasProjectRef(args) ? findProject(services, args, callerMachine(on)) : null;
      const { t3 } = snapshot.integrations;
      return {
        projects,
        empty: snapshot.projects.length === 0,
        asked: hasProjectRef(args)
          ? {
              project,
              named: projectRefText(args),
              open: project ? active.filter((t) => t.projectId === project.id && t.status !== "done") : [],
            }
          : null,
        labels: services.labels.usage(),
        ...(t3.detected ? { t3: t3.environmentId } : {}),
      };
    },
    text: ({ projects, empty, asked, labels, t3 }, { over }) => {
      const out: string[] = [];
      if (empty) {
        out.push(
          over === "cli"
            ? "The board is empty. `projects add` in a repository's folder starts a project."
            : `The board is empty. add_to_backlog or create_task with your workspacePath (through your runner) or your repository to start a project.`,
        );
      }
      for (const { project, counts, epics, pauses, attention } of projects) {
        const each = STATUSES.filter((s) => counts[s] > 0).map((s) => `${statusLabel(s)} ${counts[s]}`);
        out.push(`${projectLabel(project)} — ${each.length ? each.join(", ") : "no tasks"}  [id: ${project.id}]`);
        for (const epic of epics) out.push(`  epic ${summaryLine(epic)}`);
        for (const pause of pauses) out.push(`  ! ${pause}`);
        for (const t of attention) {
          out.push(`  ! ${taskLabel(t)} ${t.title}: ${t.attention.map((a) => a.message).join("; ")}`);
        }
      }
      if (asked) {
        out.push("");
        if (!asked.project) {
          out.push(`No project for ${asked.named} yet — it is created on first add_to_backlog/create_task.`);
        } else {
          out.push(
            `Open tasks in ${asked.project.title}:`,
            asked.open.length ? renderTaskGroups(asked.open, "  ") : "  none",
          );
        }
      }
      if (labels.length) out.push("", `Labels in use: ${labels.map((l) => `${l.name} (${l.count})`).join(", ")}`);
      if (t3 !== undefined && over === "mcp") out.push("", `T3 Code detected (environment ${t3 ?? "unknown"}).`);
      return out.join("\n");
    },
  }),

  action("projects list", {
    run: (_args, { services }) => ({ projects: services.projects.list() }),
    text: ({ projects }) =>
      projects.length === 0 ? "No projects yet." : projects.map((p) => `${projectLabel(p)}  [id: ${p.id}]`).join("\n"),
  }),

  action("projects add", {
    run: ({ repository, title }, { services }) => {
      // Without an address there is none to add: the CLI sends the folder's when it has one.
      if (!repository) throw new AppError("VALIDATION", "Say which repository, by its address");
      const { project, created } = services.projects.resolveOrCreate({ repository });
      const named = created && title ? services.projects.update(project.id, { title }) : project;
      return { project: named, created };
    },
    text: ({ project, created }) =>
      created
        ? `Added the project ${projectLabel(project)}.`
        : `The board has it already: ${projectLabel(project)}. Nothing was changed.`,
  }),

  action("machines list", {
    run: (args, on) => {
      const { services, ctx } = on;
      const project = hasProjectRef(args) ? findProject(services, args, callerMachine(on)) : null;
      if (hasProjectRef(args) && !project) return { machines: [], project: null, unknownProject: true };
      const machines = ctx.integrations.fleet.list().machines.map((machine): ListedMachine => ({
        id: machine.id,
        name: machine.name,
        note: machine.note,
        agentsAtWork: machine.agentsAtWork,
        online: machine.connection === "connected",
        wait: waitOf(ctx, machine.id, project),
        threadsBlocked: ctx.integrations.boardAccess.threadsBlocked(machine.id)?.why ?? null,
        isDefault: project?.runOn === machine.id,
        onlyPicked: machine.takesWork === "picked",
        holds: services.holds.forMachine(machine.id).map(({ taskId }) => services.tasks.summary(taskId)),
      }));
      return { machines, project, unknownProject: false };
    },
    text: ({ machines, project, unknownProject }, { over }) => {
      if (unknownProject) return "The board has no such project yet.";
      if (machines.length === 0) {
        return over === "cli"
          ? "No machine is connected, so nothing can run a task yet. Connect one on the board, in Settings → Cortex."
          : "No machine is connected, and this board runs nothing itself, so nothing can run a task yet. The user connects one in Settings → Cortex.";
      }
      const list = machineListOf(project?.runOn);
      const where = !project
        ? null
        : list
          ? `The project's tasks run on ${machineListPhrase(list, machines)}: the board picks a ready one with room as each one starts.`
          : project.runOn === ANY_MACHINE
            ? "The project's tasks run on Any machine: the board picks a ready machine with room as each one starts."
            : !project.runOn && "The project has no default machine.";
      return lines(
        `${project ? `Machines for ${project.title}` : "Machines"}:`,
        ...machines.map((machine) => machineText(machine, over)),
        where,
      );
    },
  }),
];
