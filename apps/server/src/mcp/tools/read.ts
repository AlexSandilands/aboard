import { z } from "zod";
import {
  taskLabel,
  defaultHandoffMode,
  HANDOFF_MODES,
  handoffModeError,
  MAX_PLAN_TASKS,
  planningSessionLabel,
  planTasksPrompt,
  suggestedModelLine,
  taskHandoffPrompt,
  TaskStatusInput,
  type HandoffMode,
  type TaskStatus,
  type Project,
  withBoardNote,
  type TaskDetail,
  MACHINE_IMAGE_PREFIX,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { planSkillFor, tasksToPlan } from "../../services/planning.ts";
import {
  projectLabel,
  renderEpicChildren,
  harnessOfClient,
  renderTemplate,
  renderTaskDetail,
  renderTaskGroups,
  deliveryLine,
  statusLabel,
  summaryLine,
} from "../format.ts";
import {
  callerMachine,
  boardUrl,
  boardWhere,
  childLogbook,
  epicBranchOf,
  findProject,
  isConnector,
  machineScoped,
  hasProjectRef,
  projectFields,
  projectRefText,
  run,
  safeProject,
  NOT_LET,
  agentsMayStart,
  startRefusal,
  threadCallerRefusal,
  epicDeliveryHint,
  taskField,
  textResult,
  type ToolRegistrar,
  directOnCortex,
} from "../shared.ts";
import { openRoundPointer } from "./reviews.ts";
import { renderLogbook } from "../logbookFormat.ts";
import { machineLine } from "../machineNames.ts";
import { fixPrsTrustedBots } from "../../sail/automations/fixPrs.ts";

const HOUR_MS = 3_600_000;

/** A time for board_logbook: "7d" or "36h" before now, or an ISO date or time (UTC unless it has an offset). */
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

/**
 * The reviewer reads the task through get_task too, so this must not tell it to start a reviewer itself:
 * it only says who does what. The full loop instructions come from move_task and start_review.
 */
function withOpenRoundPointer(detail: string, task: TaskDetail): string {
  const pointer = openRoundPointer(task);
  return pointer ? `${detail}\n\n${pointer}` : detail;
}

/**
 * Orientation and lookup tools: board_overview, list_projects, list_tasks, get_task, epic_overview, and
 * get_handoff_prompt.
 */
export const registerReadTools: ToolRegistrar = (server, tc) => {
  const { services, ctx } = tc;

  /**
   * What start_task_thread would do now for each of the epic's tasks left to start, from the check the tool itself
   * makes (integrations.launchWhere): where a T3 Code thread would start, where only a CLI session would, and why the
   * rest can't start now.
   */
  const startLine = (epic: TaskDetail): string => {
    const otherwise = "Start the rest as subagents or with prompts for the user.";
    if (!agentsMayStart(tc)) return `Starting tasks: start_task_thread isn't available. ${NOT_LET}. ${otherwise}`;
    const open = epic.children.filter((t) => t.status !== "done" && !t.manual && !t.archivedAt);
    if (open.length === 0) return "Starting tasks: none left to start.";
    const t3 = new Map<string, string[]>();
    const session = new Map<string, string[]>();
    const refused: string[] = [];
    const where = (taskId: string, via: "t3" | "session") => {
      try {
        const machine = ctx.integrations.launchWhere(taskId, via);
        // As start_task_thread refuses this caller there (M3).
        const callerRefused = ctx.config.role === "cortex" ? threadCallerRefusal(tc.fromRun, machine) : null;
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
    const on = (groups: Map<string, string[]>) =>
      [...groups].map(([name, labels]) => `${labels.join(", ")} on ${name}`).join("; ");
    const parts = [
      t3.size ? `T3 Code is available for ${on(t3)}.` : "",
      session.size ? `Only a CLI session (via: "session") for ${on(session)}.` : "",
      refused.length ? `Can't start now: ${refused.join("; ")}. ${otherwise}` : "",
    ];
    return `Starting tasks (start_task_thread): ${parts.filter(Boolean).join(" ")}`;
  };
  server.registerTool(
    "board_overview",
    {
      title: "Board overview",
      description:
        "Cheap orientation call. Shows every project on the user's board with task counts per status " +
        "(Backlog, Planned, In Progress, Review, Done) and anything needing attention (blocked steps, failing PRs, " +
        "threads awaiting input), plus the labels in use. Pass workspacePath (your cwd) to also list that project's open tasks. " +
        "Call this at the start of meaningful work.",
      inputSchema: { ...projectFields },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      run(() => {
        const snapshot = services.board.snapshot();
        const active = machineScoped(
          services,
          snapshot.tasks.filter((t) => !t.archivedAt),
          tc.onlyMachine,
        );
        const lines: string[] = [];
        if (snapshot.projects.length === 0) {
          lines.push(
            `The board is empty. add_to_backlog or create_task with your workspacePath (through your runner) or your repository to start a project.`,
          );
        }
        for (const project of snapshot.projects.filter((p) => !p.archivedAt)) {
          const inProject = active.filter((t) => t.projectId === project.id);
          // Epics group tasks rather than being work items, so they are listed apart from the counts.
          const tasks = inProject.filter((t) => t.kind !== "epic");
          const counts = ["backlog", "planned", "in_progress", "review", "done"]
            .map((s) => [s, tasks.filter((t) => t.status === s).length] as const)
            .filter(([, n]) => n > 0)
            .map(([s, n]) => `${statusLabel(s as TaskStatus)} ${n}`);
          lines.push(
            `${projectLabel(project)} — ${counts.length ? counts.join(", ") : "no tasks"}  [id: ${project.id}]`,
          );
          for (const epic of inProject.filter((t) => t.kind === "epic" && t.status !== "done")) {
            lines.push(`  epic ${summaryLine(epic)}`);
          }
          for (const t of tasks.filter((task) => task.attention.length > 0)) {
            lines.push(`  ! ${taskLabel(t)} ${t.title}: ${t.attention.map((a) => a.message).join("; ")}`);
          }
        }
        if (hasProjectRef(args)) {
          const project = findProject(services, args, callerMachine(tc));
          lines.push("");
          if (!project) {
            lines.push(
              `No project for ${projectRefText(args)} yet — it is created on first add_to_backlog/create_task.`,
            );
          } else {
            const open = active.filter((t) => t.projectId === project.id && t.status !== "done");
            lines.push(`Open tasks in ${project.title}:`);
            lines.push(open.length ? renderTaskGroups(open, "  ") : "  none");
          }
        }
        const labels = services.labels.usage();
        if (labels.length) lines.push("", `Labels in use: ${labels.map((l) => `${l.name} (${l.count})`).join(", ")}`);
        const t3 = snapshot.integrations.t3;
        if (t3.detected) lines.push("", `T3 Code detected (environment ${t3.environmentId ?? "unknown"}).`);
        return textResult(lines.join("\n"));
      }),
  );

  server.registerTool(
    "board_logbook",
    {
      title: "Board Logbook",
      description:
        "What happened on the board over a period, in one read-only call: tasks finished (time in each status, " +
        "review rounds, steps blocked or skipped), review findings by severity and area, Sail runs per automation " +
        "with failures (including ones the board's restart cut short), retries and give-ups, stalls (quiet tasks, " +
        "threads waiting for input), the notes agents left, and spend (estimated token cost by task, model, harness and " +
        "automation). Each section is capped, with task numbers to drill " +
        'into with get_task. Use it to look back ("how did this week go?", what keeps failing or stalling); ' +
        "board_overview and list_tasks show the board as it is now. Pass workspacePath or projectId to limit it to " +
        "one project.",
      inputSchema: {
        since: z
          .string()
          .min(1)
          .describe(
            'Start of the period: an ISO date or time (UTC unless it has an offset), or how long ago: "24h", "7d".',
          ),
        until: z.string().min(1).optional().describe("End of the period, in the same forms as since. Defaults to now."),
        ...projectFields,
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      run(() => {
        const now = Date.now();
        const from = parseLogbookTime(args.since, "since", now);
        const to = args.until ? parseLogbookTime(args.until, "until", now) : new Date(now);
        if (from >= to) throw new AppError("VALIDATION", "since must be before until");
        let projectId: string | undefined;
        if (hasProjectRef(args)) {
          const project = findProject(services, args, callerMachine(tc));
          if (!project) return textResult(`No Logbook for ${projectRefText(args)}: no such project.`);
          projectId = project.id;
        }
        return textResult(renderLogbook(services.logbook.between(from, to, projectId, tc.onlyMachine)));
      }),
  );

  server.registerTool(
    "list_projects",
    {
      title: "List projects",
      description: "Lists projects (swimlanes) on the board with their ids, workspace paths and repositories.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    () =>
      run(() => {
        const projects = services.projects.list();
        if (projects.length === 0) return textResult("No projects yet.");
        return textResult(projects.map((p: Project) => `${projectLabel(p)}  [id: ${p.id}]`).join("\n"));
      }),
  );

  server.registerTool(
    "list_templates",
    {
      title: "List task templates",
      description:
        "Lists the user's task templates: starting points such as Bug, Spike and Feature, each with the title " +
        "pattern, labels and plan steps it fills in. Pass workspacePath (your cwd) to see the ones available in " +
        "that project (board-wide ones plus the project's own). Use a template by passing its name as template to " +
        "add_to_backlog or create_task. You can't create or edit templates; the user does that in Settings.",
      inputSchema: { ...projectFields },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      run(() => {
        const project = hasProjectRef(args) ? findProject(services, args, callerMachine(tc)) : null;
        const templates = services.templates.list(project ? { projectId: project.id } : undefined);
        // An unknown project has no templates of its own, only the board-wide ones.
        const shown = hasProjectRef(args) && !project ? templates.filter((t) => t.projectId === null) : templates;
        if (shown.length === 0) return textResult("No templates. The user can add some in Settings.");
        const projects = new Map(services.projects.list({ includeArchived: true }).map((p) => [p.id, p]));
        const text = shown.map((t) => renderTemplate(t, t.projectId ? projects.get(t.projectId) : undefined));
        return textResult(text.join("\n\n"));
      }),
  );

  server.registerTool(
    "list_tasks",
    {
      title: "List tasks",
      description:
        "Lists tasks as compact one-line summaries grouped by status (progress, current step, links, attention). " +
        "Filter by project (workspacePath/projectId), status, labels (any of), free text (matches title, description, " +
        "#number, ticket keys, labels), epic or attentionOnly. Epics are listed too, marked [epic], and a task in one " +
        "says which. Use it to find the task you should resume, then call get_task.",
      inputSchema: {
        ...projectFields,
        status: TaskStatusInput.optional().describe("Only tasks in this status."),
        epic: z.string().min(1).optional().describe('Only the tasks in this epic: "#12", "12" or its uuid.'),
        query: z.string().optional().describe("Free-text filter."),
        labels: z
          .array(z.string().min(1))
          .optional()
          .describe('Only tasks with any of these labels, e.g. ["ui", "backend"].'),
        attentionOnly: z.boolean().optional().describe("Only tasks needing attention."),
        includeArchived: z.boolean().optional(),
        limit: z.number().int().min(1).max(500).optional().describe("Max tasks to show (default 100)."),
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      run(() => {
        let projectId: string | undefined;
        if (hasProjectRef(args)) {
          const project = findProject(services, args, callerMachine(tc));
          if (!project) return textResult(`No tasks yet for ${projectRefText(args)}.`);
          projectId = project.id;
        }
        const all = services.tasks.summaries({
          ...(projectId ? { projectId } : {}),
          ...(args.status ? { status: args.status } : {}),
          ...(args.query ? { query: args.query } : {}),
          ...(args.labels?.length ? { labels: args.labels } : {}),
          ...(args.attentionOnly ? { attentionOnly: true } : {}),
          ...(args.includeArchived ? { includeArchived: true } : {}),
          ...(args.epic ? { epicId: services.tasks.resolveId(args.epic) } : {}),
        });
        // attentionOnly matched every flag; a run limited to one machine's runs doesn't see the others' Sail flags.
        const tasks = machineScoped(services, all, tc.onlyMachine).filter(
          (t) => !args.attentionOnly || t.attention.length > 0,
        );
        if (tasks.length === 0) return textResult("No matching tasks.");
        const limit = args.limit ?? 100;
        const shown = tasks.slice(0, limit);
        const lines: string[] = [];
        if (projectId) {
          lines.push(renderTaskGroups(shown));
        } else {
          const projects = new Map(services.projects.list({ includeArchived: true }).map((p) => [p.id, p]));
          const projectIds = [...new Set(shown.map((t) => t.projectId))];
          for (const id of projectIds) {
            lines.push(`${projectLabel(projects.get(id))}:`);
            lines.push(
              renderTaskGroups(
                shown.filter((t) => t.projectId === id),
                "  ",
              ),
            );
          }
        }
        if (tasks.length > shown.length)
          lines.push(`(${tasks.length - shown.length} more — narrow the filter or raise limit)`);
        return textResult(lines.join("\n"));
      }),
  );

  server.registerTool(
    "get_task",
    {
      title: "Get task",
      description:
        "The 'where was I' call. Full task detail: description, plan context, every phase/step with its status " +
        "and id (1.2 [x] ...), the current step, links with live PR/thread state, and recent Logbook entries including " +
        "handover notes. ALWAYS call this before resuming work on an existing task, then act on any 'Missing links' " +
        (directOnCortex(tc)
          ? "it lists (the task's ticket). Images the user pasted into the text (a screenshot of a bug) "
          : "it lists (the task's ticket and, if you're working on it, your own session or thread). Images the user pasted into the text (a screenshot of a bug) ") +
        (directOnCortex(tc)
          ? "are listed under 'Images' with their addresses on this server: fetch them to look at them."
          : "are listed under 'Images' with their absolute file paths: open them with your file tools."),
      inputSchema: {
        task: taskField,
        logbook: z
          .number()
          .int()
          .min(0)
          .max(100)
          .optional()
          .describe("How many recent Logbook entries to show (default 10)."),
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      run(() => {
        const [task] = machineScoped(
          services,
          [services.tasks.detail(services.tasks.resolveId(args.task))],
          tc.onlyMachine,
        ) as [TaskDetail];
        const detail = renderTaskDetail(task, safeProject(services, task.projectId), {
          logbook: args.logbook ?? 10,
          labelsInUse: services.labels.usage(),
          // The call reaches Cortex as the machine's, so the agent's client is the one its runner read.
          sessionHarness: harnessOfClient(tc.passedOn?.client),
          progress: { now: Date.now() },
          autoReview: services.reviews.effectiveAutoReview(task.id),
          // For a machine's agent, which can't sign in here: names the machine fetches each by and puts its file's
          // path in place of (ADR 0042).
          images: tc.passedOn
            ? services.attachments
                .forTask(task.id)
                .map((image) => ({ ...image, path: `${MACHINE_IMAGE_PREFIX}${image.id}` }))
            : services.attachments.forTask(task.id),
          ...(tc.passedOn ? {} : { imagesUrl: `${boardUrl(ctx)}/api/attachments` }),
          ticketSystems: services.settings.get().ticketSystems,
          trustedBots: fixPrsTrustedBots(services, task),
          modelSettings: services.settings.get(),
          epicBranch: epicBranchOf(services, task),
          canApprove: isConnector(),
          boardLine: boardWhere(tc),
          machineLine: machineLine(ctx, task),
          // Only an agent on a machine has a session or thread the board can open there.
          selfLinkHints: Boolean(tc.passedOn),
          ...(task.kind === "epic" ? { childLogbook: childLogbook(services, task, tc.onlyMachine) } : {}),
        });
        return textResult(withOpenRoundPointer(detail, task));
      }),
  );

  server.registerTool(
    "epic_overview",
    {
      title: "Epic overview",
      description:
        "How every task in an epic is getting on, in one call: each task's status, progress and current step, " +
        "anything needing attention (blocked steps, failing PRs, open review findings), its review round, its live " +
        "T3 thread, its latest note and its newest activity. Use it to monitor an epic's tasks, however they were " +
        "started (T3 threads, subagents or sessions the user opened), and which of them start_task_thread can start " +
        "now, on which machine, as a T3 Code thread or only a CLI session. get_task on the epic shows the same list.",
      inputSchema: { task: taskField.describe('The epic: "#12", "12" or its uuid.') },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      run(() => {
        const [epic] = machineScoped(
          services,
          [services.tasks.detail(services.tasks.resolveId(args.task))],
          tc.onlyMachine,
        ) as [TaskDetail];
        if (epic.kind !== "epic") {
          throw new AppError(
            "VALIDATION",
            epic.parent
              ? `${taskLabel(epic)} is a task in epic ${taskLabel(epic.parent)}; call epic_overview on that`
              : `${taskLabel(epic)} is a task, not an epic; use get_task`,
          );
        }
        const project = safeProject(services, epic.projectId);
        const header = `Epic ${taskLabel(epic)} ${epic.title} [${statusLabel(epic.status)}]  ·  ${projectLabel(project)}`;
        const t3 = project ? startLine(epic) : "Starting tasks: its project is missing.";
        const delivery = deliveryLine(epic) ?? "Delivery: pull requests to the default branch, which the user merges.";
        const hint = epicDeliveryHint(ctx, epic.id);
        const ask = hint ? `\n\nEpic delivery not chosen:\n- ${hint}` : "";
        return textResult(
          `${header}\n${delivery}\n${t3}\n\n${renderEpicChildren(epic, childLogbook(services, epic, tc.onlyMachine), services.settings.get())}${ask}`,
        );
      }),
  );

  server.registerTool(
    "get_handoff_prompt",
    {
      title: "Get a task's hand-off prompt",
      description:
        "The prompt that starts an agent session on a task, the same one the board's Copy prompt button gives. " +
        "Use it when orchestrating an epic: pass subagent: true for the prompt to give a subagent you start (it " +
        "reports back instead of asking the user or running its own review loop; the task needs a plan first), or leave it off for a prompt the " +
        "user pastes into a new session. mode defaults to work for a subagent, else to the task's suggested one: " +
        "plan for tasks in Backlog or without a plan, work otherwise, orchestrate for an epic. " +
        'To plan several tasks of one project in one session, pass tasks (["#3", "#4"]) instead of task: the result ' +
        "is the planning prompt that walks the user through a plan for each.",
      inputSchema: {
        task: taskField.optional(),
        tasks: z
          .array(z.string().min(1))
          .min(1)
          .max(MAX_PLAN_TASKS)
          .optional()
          .describe('Several tasks of one project to plan together: "#42", "42" or uuids. Plan mode only.'),
        mode: z
          .enum(HANDOFF_MODES)
          .optional()
          .describe(
            "work: pick the task up. plan: shape its plan with the user. orchestrate: an epic's prompt. followup: " +
              "ask about, test or fix finished work (Review or Done).",
          ),
        subagent: z.boolean().optional().describe("The prompt for a subagent you start. Work mode only."),
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      run(() => {
        if (args.tasks) {
          if (args.task) throw new AppError("VALIDATION", "Pass task or tasks, not both");
          if ((args.mode && args.mode !== "plan") || args.subagent) {
            throw new AppError("VALIDATION", "Several tasks get only a planning prompt: mode plan, not for a subagent");
          }
          const projectId = services.tasks.summary(services.tasks.resolveId(args.tasks[0]!)).projectId;
          const tasks = tasksToPlan(services, projectId, args.tasks);
          const prompt = planTasksPrompt({
            project: services.projects.get(projectId),
            tasks,
            skill: planSkillFor(services, projectId),
            boardUrl: boardUrl(ctx),
          });
          return textResult(`Plan prompt for ${planningSessionLabel(tasks).replace(/^Planning /, "")}. Pass it on as it is:
---
${withBoardNote(prompt, ctx.server?.ref() ?? null)}
---`);
        }
        if (!args.task) throw new AppError("VALIDATION", "Pass task, or tasks to plan several at once");
        const task = services.tasks.summary(services.tasks.resolveId(args.task));
        const subagent = args.subagent ?? false;
        // A subagent only ever gets a work prompt; its orchestrator plans the task first.
        const mode: HandoffMode = args.mode ?? (subagent ? "work" : defaultHandoffMode(task));
        const problem = handoffModeError(task, mode, subagent);
        if (problem) throw new AppError("VALIDATION", problem);
        const { modelTiers, modelProfiles } = services.settings.get();
        const prompt = taskHandoffPrompt({
          task,
          boardUrl: boardUrl(ctx),
          mode,
          subagent,
          modelTiers,
          modelProfiles,
          epicBranch: mode === "followup" ? epicBranchOf(services, task) : null,
        });
        const name = mode === "followup" ? "Follow-up" : `${mode[0]!.toUpperCase()}${mode.slice(1)}`;
        const head = `${name} prompt for ${taskLabel(task)}${subagent ? ", for a subagent" : ""}. Pass it on as it is:`;
        // A subagent can't switch its own model, so the suggestion goes to the orchestrator that starts it.
        const model = subagent
          ? suggestedModelLine(
              task,
              modelTiers,
              "Start the subagent on that model if you can choose one.",
              modelProfiles,
            )
          : null;
        const tail = model
          ? `

${model}`
          : "";
        return textResult(`${head}
---
${withBoardNote(prompt, ctx.server?.ref() ?? null)}
---${tail}`);
      }),
  );
};
