import { z } from "zod";
import {
  taskLabel,
  classifyLink,
  CloseTaskInput,
  isAtPick,
  isMockupLink,
  isT3ThreadId,
  rejectedValueText,
  SELF_LINK_T3_REFUSED,
  TaskResolution,
  TaskStatusInput,
  type LinkInput,
  type T3ThreadRef,
  hasPickStep,
  PICK_STEP,
  pickIsMade,
  type TaskDetail,
  webAddressesIn,
  taskField,
  actorField,
} from "@repo/contracts";
import type { AppContext } from "../../app.ts";
import { cameFromField, needsApprovalNote } from "./approvals.ts";
import { AppError } from "../../errors.ts";
import { missingScreenshotsWarning, resolutionText, socialBreakHint, statusLabel } from "../format.ts";
import {
  exceptMachinesField,
  machineArgs,
  machineField,
  machineHint,
  machinesField,
  newTaskMachineNote,
  type MachineArgs,
} from "../machineNames.ts";
import { openRoundInstructions } from "./reviews.ts";
import {
  autoMergeField,
  checkValue,
  checkWithUserField,
  isConnector,
  sailField,
  sailValue,
  reviewModelField,
  reviewModelValue,
  operationModelsField,
  operationModelsValue,
  prReviewersField,
  prReviewersValue,
  manualField,
  priorityField,
  dueDateField,
  blockedByField,
  deliveryBranchField,
  deliveryField,
  epicField,
  generalField,
  hasProjectRef,
  labelsField,
  suggestedModelField,
  targetBranchField,
  planFromArgs,
  planInputFields,
  projectFields,
  projectRef,
  requireProjectRef,
  requireWritingProject,
  RICH_MARKDOWN_HINT,
  run,
  t3ThreadField,
  t3ThreadFieldOnCortex,
  directOnCortex,
  taskResult,
  textResult,
  type ToolContext,
  type ToolRegistrar,
  newProjectNotice,
  writingProject,
} from "../shared.ts";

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

const PLAN_REQUIRED_HINT =
  "Fix: call set_plan for this task (phases with concrete steps, or a markdown checklist), then retry move_task. " +
  "Only Backlog tasks may exist without a plan. If the work was already delivered by another task, is a duplicate, or " +
  "won't be done, use close_task instead; it needs no plan.";

const linksField = z
  .array(z.string().min(1))
  .optional()
  .describe(
    "Ticket keys, PR URLs, URLs or a bare T3 thread id to attach. Ticket keys in the title may be linked automatically; unlink removes a wrong one.",
  );
/** `linksField` for an agent calling Cortex itself, which can't look up a bare T3 thread id or tell which is yours. */
const linksFieldOnCortex = z
  .array(z.string().min(1))
  .optional()
  .describe(
    "Ticket keys, PR URLs or URLs to attach. Not your own thread or session: this server can't tell which is yours. Ticket keys in the title may be linked automatically; unlink removes a wrong one.",
  );

/**
 * The links to create a task with, and what to say about the values left out. A value that can't be linked (one no
 * ticket system matches, on a board with no systems, or a T3 thread the board can't find) would otherwise fail the
 * whole create. Values go through resolveLinkInput first, as on `link`, so a bare T3 thread id works here too.
 */
async function linkInputs(
  { services, ctx, passedOn }: Pick<ToolContext, "services" | "ctx" | "passedOn">,
  args: { links?: string[] | undefined; t3Thread?: T3ThreadRef | undefined },
): Promise<{ links: LinkInput[]; note: string }> {
  const ticketSystems = services.settings.get().ticketSystems;
  const known = (value: string) =>
    isT3ThreadId(value) ||
    classifyLink(value, { ticketSystems }) !== null ||
    classifyLink(value.toUpperCase(), { ticketSystems })?.kind === "ticket";
  const values = args.links ?? [];
  const links: LinkInput[] = [];
  const notes: string[] = [];
  for (const value of values.filter(known)) {
    try {
      const { input, warning } = await ctx.integrations.resolveLinkInput({ value });
      links.push(input);
      if (warning) notes.push(`Warning: ${warning}.`);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      const retry = isT3ThreadId(value) ? ` ${SELF_LINK_T3_REFUSED}` : "";
      notes.push(`Not linked: ${rejectedValueText(value)} (${error.message}).${retry}`);
    }
  }
  if (args.t3Thread) {
    // In the T3 Code of the machine that passed the call on (ADR 0042), as on `link`.
    const machine = passedOn ? { machine: { id: passedOn.instanceId, name: passedOn.name } } : {};
    links.push({ t3Thread: { ...args.t3Thread, ...machine } });
  }
  const skipped = values.filter((value) => !known(value)).map(rejectedValueText);
  if (skipped.length) {
    notes.push(
      `Not linked: ${skipped.join(", ")} (no ticket system set up in Settings matches ${skipped.length === 1 ? "it" : "them"}).`,
    );
  }
  return { links, note: notes.map((n) => ` ${n}`).join("") };
}

/** The machine to set on a new task, checked before anything is made; null for none named. */
function newTaskMachine(ctx: AppContext, args: MachineArgs & { manual?: boolean | undefined }): string | null {
  const runOn = machineArgs(ctx, args);
  if (runOn && args.manual) {
    throw new AppError("VALIDATION", "A manual task is a person's to do, so no machine runs it.");
  }
  return runOn ?? null;
}

function assertDeliveryBranch(args: { delivery?: string | undefined; deliveryBranch?: string | undefined }): void {
  if (args.deliveryBranch && args.delivery !== "integration") {
    throw new AppError("VALIDATION", 'deliveryBranch goes with delivery: "integration", on an epic.');
  }
}

/**
 * Task lifecycle tools: add_to_backlog, create_task, create_epic, move_task, close_task, update_task,
 * add_note, request_attention.
 */
export const registerTaskTools: ToolRegistrar = (server, tc) => {
  const { services, ctx, actor, passedOn } = tc;
  const direct = directOnCortex(tc);
  const linksArg = direct ? linksFieldOnCortex : linksField;
  server.registerTool(
    "add_to_backlog",
    {
      title: "Add a task to the backlog",
      description:
        "Add a task to the Backlog column with one call: an idea, a known to-do, a ticket or GitHub issue " +
        "to pick up later, or anything the user asks you to log. Backlog tasks need no plan. Don't log a small or " +
        "related problem you find while writing a task's code (the same bug elsewhere, a broken test, a wrong doc): " +
        "fix it now, unless the plan gives a reason to leave it. Log one only when it is large, risky (a migration, " +
        "security, what Sail may do by itself) or about something else, after checking with list_tasks that no task " +
        "covers it (add_note on that one instead), then carry on. " +
        "Pass workspacePath (your cwd; a git worktree counts as its main repo). If the board " +
        "doesn't know the repo yet it creates a project for it, and the result starts by saying so. For work that belongs to no code project (a " +
        "document to update, something to review), pass general: true instead: it files the task in the General " +
        "project. Pass the ticket key in links if there is one, " +
        "epic when it is part of a larger feature, blockedBy when other tasks must finish first" +
        (direct ? ". " : ", and, if you are filing work you will do in T3 Code, your thread id in links. ") +
        "Set sail only if the user has said whether Sail may start it, checkWithUser " +
        "only if the user has said when the task checks with them, priority only if the user has asked for it, and machine " +
        "(or machines, exceptMachines) only if the user has named the machines it should run on. Pass " +
        "manual: true for a to-do a person does rather than code (agents and Sail leave it alone).",
      inputSchema: {
        title: z.string().min(1).describe("Short imperative title."),
        description: z
          .string()
          .optional()
          .describe("Markdown: what and why, enough context for someone picking it up later."),
        ...projectFields,
        general: generalField,
        epic: epicField.optional(),
        blockedBy: blockedByField.optional(),
        links: linksArg,
        labels: labelsField.optional(),
        sail: sailField.optional(),
        checkWithUser: checkWithUserField.optional(),
        autoMerge: autoMergeField.optional(),
        priority: priorityField.optional(),
        targetBranch: targetBranchField.optional(),
        manual: manualField.optional(),
        machine: machineField.optional(),
        machines: machinesField.optional(),
        exceptMachines: exceptMachinesField.optional(),
        t3Thread: (direct ? t3ThreadFieldOnCortex : t3ThreadField).optional(),
        cameFrom: cameFromField(),
        actor: actorField,
      },
    },
    (args) =>
      run(async () => {
        requireWritingProject(args);
        const runOn = newTaskMachine(ctx, args);
        const { project, created } = writingProject(services, args, passedOn);
        if (args.targetBranch) await ctx.integrations.checkTargetBranch(project.id, args.targetBranch);
        const { links, note } = await linkInputs({ services, ctx, passedOn }, args);
        const waits = newTaskMachineNote(ctx, project.id, runOn);
        const task = services.tasks.create(
          {
            projectId: project.id,
            title: args.title,
            ...(args.description ? { description: args.description } : {}),
            ...(args.epic ? { epicId: args.epic } : {}),
            ...(args.blockedBy?.length ? { blockedBy: args.blockedBy } : {}),
            ...(links.length ? { links } : {}),
            ...(args.labels?.length ? { labels: args.labels } : {}),
            ...(args.sail ? { sail: sailValue(args.sail) } : {}),
            ...checkValue(args),
            ...(args.priority ? { priority: true } : {}),
            ...(args.targetBranch ? { targetBranch: args.targetBranch } : {}),
            ...(args.manual ? { manual: true } : {}),
            ...(args.cameFrom ? { cameFrom: args.cameFrom } : {}),
            actor: actor(args.actor),
          },
          { runOn },
        );
        const hint = machineHint(ctx, services.tasks.summary(task.id));
        const where = task.parent ? ` in epic ${taskLabel(task.parent)}` : "";
        return textResult(
          `${newProjectNotice(project, created, "this task")}Added ${taskLabel(task)} "${task.title}" to Backlog in ${project.title}${where}.${needsApprovalNote(task)}${note}${waits}${hint ? `\n\n${hint}` : ""}`,
        );
      }),
  );

  server.registerTool(
    "create_task",
    {
      title: "Create a planned task",
      description:
        "Create a task you are about to work on, with its plan, in one call. Lands in Planned. A plan is required: " +
        "either structured `phases` or a `markdown` checklist. A good plan has 1-4 phases, each with 3-8 concrete, " +
        "verifiable steps ('Add links table migration', not 'Do backend'). Optionally attach links (PR URLs, ticket " +
        "keys, URLs; link the ticket now, not at PR time)" +
        (direct
          ? ". "
          : " and, when running inside T3 Code, your thread id, so the user can jump back to your thread. ") +
        "Tag it with labels for the kind of work (ui, backend, ...) and set " +
        "suggestedModel to the tier its implementation needs, epic when it is part of a larger feature, and " +
        "blockedBy when other tasks must be Done first. For work that belongs to no code project, pass general: true " +
        "instead of workspacePath. When the result asks about the Sail flag, ask the user " +
        "before setting sail; set checkWithUser and priority only if the user has asked for them, and machine (or machines, exceptMachines) only " +
        "if they have named the ones it should run on (ask when the result says the task has none). A manual task (manual: true, a " +
        "to-do for a person rather than code) needs no plan. " +
        "For something you are not doing now, use add_to_backlog instead.",
      inputSchema: {
        title: z.string().min(1).describe("Short imperative title."),
        description: z.string().optional().describe(`Markdown: what and why. ${RICH_MARKDOWN_HINT}`),
        ...projectFields,
        general: generalField,
        epic: epicField.optional(),
        blockedBy: blockedByField.optional(),
        ...planInputFields,
        links: linksArg,
        labels: labelsField.optional(),
        sail: sailField.optional(),
        checkWithUser: checkWithUserField.optional(),
        autoMerge: autoMergeField.optional(),
        priority: priorityField.optional(),
        targetBranch: targetBranchField.optional(),
        manual: manualField.optional(),
        machine: machineField.optional(),
        machines: machinesField.optional(),
        exceptMachines: exceptMachinesField.optional(),
        t3Thread: (direct ? t3ThreadFieldOnCortex : t3ThreadField).optional(),
        cameFrom: cameFromField(),
        actor: actorField,
      },
    },
    (args) =>
      run(async () => {
        requireWritingProject(args);
        const plan = planFromArgs(args);
        // Before a project is made for it, so a refused call doesn't leave one behind.
        if (!plan && !args.manual) {
          throw new AppError(
            "VALIDATION",
            "create_task needs a plan (phases or markdown). Use add_to_backlog for unplanned work.",
          );
        }
        const runOn = newTaskMachine(ctx, args);
        const { project, created } = writingProject(services, args, passedOn);
        if (args.targetBranch) await ctx.integrations.checkTargetBranch(project.id, args.targetBranch);
        const { links, note } = await linkInputs({ services, ctx, passedOn }, args);
        const waits = newTaskMachineNote(ctx, project.id, runOn);
        const task = services.tasks.create(
          {
            projectId: project.id,
            title: args.title,
            ...(args.description ? { description: args.description } : {}),
            ...(args.epic ? { epicId: args.epic } : {}),
            ...(args.manual ? { status: "planned" as const } : {}),
            ...(args.blockedBy?.length ? { blockedBy: args.blockedBy } : {}),
            ...(plan ? { plan } : {}),
            ...(links.length ? { links } : {}),
            ...(args.labels?.length ? { labels: args.labels } : {}),
            ...(args.sail ? { sail: sailValue(args.sail) } : {}),
            ...checkValue(args),
            ...(args.priority ? { priority: true } : {}),
            ...(args.targetBranch ? { targetBranch: args.targetBranch } : {}),
            ...(args.manual ? { manual: true } : {}),
            ...(args.cameFrom ? { cameFrom: args.cameFrom } : {}),
            actor: actor(args.actor),
          },
          { runOn },
        );
        return taskResult(
          ctx,
          task.id,
          `${newProjectNotice(project, created, "this task")}Created task ${taskLabel(task)} in ${project.title}.${note}${waits}`,
          { planningHints: true, passedOn },
        );
      }),
  );

  server.registerTool(
    "create_epic",
    {
      title: "Create an epic",
      description:
        "Create an epic: a large feature that groups several tasks in one project, shown as a band across the " +
        "columns its tasks are in. An epic has no plan and no column of its own: its tasks carry the plans, and its " +
        "status follows them (the furthest-back open task sets it; Done once they all are). Pass tasks to put " +
        'existing tasks in it now; add new ones later with create_task or add_to_backlog (epic: "#N"). Epics don\'t ' +
        "nest. " +
        (direct ? "" : "Link the T3 thread that will coordinate it by passing its id in links. ") +
        "Pass delivery only once the user has chosen " +
        "how its tasks are delivered (pull requests to main, or an integration branch).",
      inputSchema: {
        title: z.string().min(1).describe("Short name for the feature."),
        description: z.string().optional().describe("Markdown: the goal, scope and how the tasks fit together."),
        ...projectFields,
        tasks: z
          .array(z.string().min(1))
          .optional()
          .describe('Existing tasks to put in the epic: "#42", "42" or uuids, all in the same project.'),
        links: linksArg,
        labels: labelsField.optional(),
        t3Thread: (direct ? t3ThreadFieldOnCortex : t3ThreadField).optional(),
        delivery: deliveryField.optional(),
        deliveryBranch: deliveryBranchField.optional(),
        actor: actorField,
      },
    },
    (args) =>
      run(async () => {
        requireProjectRef(args);
        assertDeliveryBranch(args);
        const { project, created } = services.projects.resolveOrCreate(projectRef(args, passedOn));
        // Check every task first, so a bad reference doesn't leave a half-filled epic behind.
        const children = (args.tasks ?? []).map((ref) => services.tasks.summary(services.tasks.resolveId(ref)));
        for (const child of children) {
          if (child.kind === "epic")
            throw new AppError("VALIDATION", `${taskLabel(child)} is an epic; epics don't nest`);
          if (child.projectId !== project.id) {
            throw new AppError(
              "VALIDATION",
              `${taskLabel(child)} is in another project; an epic's tasks share its project`,
            );
          }
          if (child.parent) {
            throw new AppError(
              "VALIDATION",
              `${taskLabel(child)} is already in epic ${taskLabel(child.parent)}. To move it, call update_task(task, epic) after creating this epic.`,
            );
          }
        }
        const { links, note } = await linkInputs({ services, ctx, passedOn }, args);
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
        const added = children.length ? ` with ${children.map((c) => taskLabel(c)).join(", ")}` : "";
        const headline = `${newProjectNotice(project, created, "this epic")}Created epic ${taskLabel(epic)} in ${project.title}${added}.${note}`;
        if (args.delivery) {
          try {
            await ctx.integrations.setEpicDelivery(epic.id, args.delivery, actor(args.actor), {
              branch: args.deliveryBranch,
            });
          } catch (error) {
            // The epic exists either way; say why its delivery didn't change rather than fail the whole call.
            const why = error instanceof AppError ? error.message : String(error);
            return taskResult(ctx, epic.id, `${headline} Its delivery wasn't set: ${why}`, {
              deliveryHint: true,
              passedOn,
            });
          }
        }
        return taskResult(ctx, epic.id, headline, { deliveryHint: true, passedOn });
      }),
  );

  server.registerTool(
    "move_task",
    {
      title: "Move task to a status",
      description:
        "Change a task's status: backlog -> planned -> in_progress -> review -> done (any direction is allowed). " +
        "Move to in_progress when you start implementing" +
        (direct ? "" : " (the result says how to link your own session or thread)") +
        ", to review when the work is done, and to done " +
        "when merged or verified. Mark every plan step done (or skipped) before moving on to review or done; the result lists any still open. Leaving Backlog requires a plan, except for a manual task; if you get PLAN_REQUIRED, call set_plan first. " +
        (direct
          ? ""
          : "Moving a task no machine holds to in_progress or review puts it on the machine you call from; one the user set to run on another machine is refused. ") +
        "With auto-review on, moving to review opens a local review round and the result tells you how to run " +
        "the review loop; finish it before opening the PR (a PR opened earlier is reviewed on GitHub too), then always open the PR and link it, even if findings are still open at the round limit (list them in the PR description), or push to the PR already linked. Otherwise link the PR before moving to review. " +
        "beforeTask/afterTask optionally position it within the column. An epic's status follows its tasks, so it " +
        "isn't moved, with two exceptions. An integration epic stays in Review once its tasks are done, until its PR " +
        "from its branch merges into the default branch; when it merged some other way, move_task(epic, done) marks " +
        "it merged. Do that only when the user says the branch merged, never on your own. And moving an epic closed " +
        "with close_task out of Done (to any status) reopens it: its status follows its tasks again.",
      inputSchema: {
        task: taskField,
        status: TaskStatusInput,
        beforeTask: z.string().optional().describe("Place before this task (same project and status)."),
        afterTask: z.string().optional().describe("Place after this task (same project and status)."),
        actor: actorField,
      },
    },
    (args) =>
      run(
        () => {
          const id = services.tasks.resolveId(args.task);
          const before = services.tasks.detail(id);
          const wasDone = before.status === "done";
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
          const {
            moved: summary,
            taken,
            refused,
          } = passedOn
            ? ctx.integrations.fleetSync.moveFrom(id, passedOn.machineId, args.status, actor(args.actor), move)
            : { moved: move(), taken: false, refused: null };
          // Finished by the same move (its PRs were merged already), it runs nowhere.
          const machine =
            summary.status === "done"
              ? null
              : taken
                ? `${passedOn!.name} has it now: the task runs on the machine you called from.`
                : refused
                  ? `The task is on no machine, as ${passedOn!.name} can't take it: ${refused.replace(/[.\s]+$/, "")}.`
                  : null;
          // Entering Review with every PR already merged completes the task straight away.
          const moved =
            summary.kind === "epic" && before.resolution !== null && summary.resolution === null
              ? `Reopened ${taskLabel(summary)}; its status follows its tasks again, so it is ${statusLabel(summary.status)}.`
              : summary.kind === "epic"
                ? `Marked ${taskLabel(summary)}'s branch merged into the default branch; the epic is ${statusLabel(summary.status)}.`
                : summary.status === args.status
                  ? `Moved ${taskLabel(summary)} to ${statusLabel(summary.status)}.`
                  : `Moved ${taskLabel(summary)} to ${statusLabel(args.status)}; its PRs are already merged, so it went on to ${statusLabel(summary.status)}.`;
          const review = summary.status === "review" ? openRoundInstructions(services, id) : null;
          // The PR was opened before the loop (the old order): it can be reviewed on GitHub while the loop runs.
          const early =
            review && summary.links.some((l) => l.kind === "pr")
              ? "A pull request is already linked. Finish the local review loop below first, and push every fix to that PR; don't open another. Until the loop ends, Sail holds off its own review of the PR."
              : null;
          // Only the move into Review: the capture is checked before the PR, not on every later move. Only an agent on a
          // machine, whose runner reads the files it attaches; one calling Cortex itself puts them in the PR.
          const screenshots =
            summary.status === "review" && args.status === "review" && passedOn
              ? missingScreenshotsWarning(services.tasks.detail(id))
              : null;
          return taskResult(ctx, id, [moved, machine, screenshots, early, review].filter(Boolean).join("\n\n"), {
            closing: summary.kind !== "epic" && summary.status === "done" && !wasDone,
            passedOn,
            ...(summary.status === "in_progress" && args.status === "in_progress"
              ? { working: true, selfLink: `Implementing ${taskLabel(summary)}` }
              : {}),
          });
        },
        { PLAN_REQUIRED: PLAN_REQUIRED_HINT },
      ),
  );

  server.registerTool(
    "close_task",
    {
      title: "Close a task as done elsewhere, duplicate or won't do",
      description:
        "Close a task without doing it here: resolution 'completed' when another task already delivered it, " +
        "'duplicate' when another task covers the same thing, 'wont_do' when it is no longer wanted. Moves it to " +
        "Done with no plan needed and records the link, so the other task shows it also resolved this one. Prefer " +
        "this to archiving. completed/duplicate need byTask; wont_do must not have one. Moving the task out of " +
        "Done later reopens it and clears the resolution. An epic can be closed too (not against one of its own " +
        "tasks): its open tasks are closed with it as wont_do, its done ones are left as they are, and it stays in " +
        "Done until one of its tasks is open again (reopened or added), which reopens it. Closing an integration " +
        "epic leaves its branch unmerged. Ask the user before closing an epic that still has open tasks.",
      inputSchema: {
        task: taskField,
        resolution: TaskResolution,
        byTask: z.string().optional().describe('The task that delivered or duplicates this one: "#42", "42" or uuid.'),
        actor: actorField,
      },
    },
    (args) =>
      run(() => {
        const input = CloseTaskInput.parse({ resolution: args.resolution, byTask: args.byTask });
        const id = services.tasks.resolveId(args.task);
        const byTaskId = input.byTask ? services.tasks.resolveId(input.byTask) : undefined;
        // An epic's open tasks close with it; the result names them.
        const before = services.tasks.detail(id);
        const open =
          before.kind === "epic" ? before.children.filter((c) => c.status !== "done" && c.archivedAt === null) : [];
        const task = services.tasks.close(
          id,
          { resolution: input.resolution, ...(byTaskId ? { byTaskId } : {}) },
          actor(args.actor),
        );
        const withIt = open.length
          ? ` Closed its open tasks with it as won't do: ${open.map((c) => taskLabel(c)).join(", ")}.`
          : "";
        return taskResult(
          ctx,
          id,
          `Closed ${taskLabel(task)} as ${resolutionText(task) ?? task.resolution}.${withIt}`,
          {
            passedOn,
          },
        );
      }),
  );

  server.registerTool(
    "update_task",
    {
      title: "Update task fields",
      description:
        "Edit a task's title, description, plan context, labels, suggested model, reviewer model, Sail flag, when it checks with the user, target branch, due date, manual flag, the machine it runs on, or archive/unarchive it. " +
        "The Sail flag lets the board start the task by itself, and checkWithUser says whether its PR may merge without " +
        "the user and whether they pick from a mockup first, so set either only after the user has said so, dueDate (YYYY-MM-DD, null clears it) only when the user gives a date, and machine, machines or exceptMachines only when the user names them. To move the task to a different " +
        "project pass moveToProjectId, moveToWorkspacePath or moveToRepository (the target project must already exist); that takes " +
        "it out of its epic unless you also pass an epic there. Pass epic to put the task in an epic (or move it " +
        "to another), or epic: null to take it out. Pass addBlockedBy / removeBlockedBy to set or clear the tasks " +
        "that must be Done before this one (it is blocked while any blocker isn't Done). On an epic, delivery sets how " +
        "its tasks are delivered; set it only once the user has chosen. " +
        "For plan steps use set_plan/update_plan/add_steps/update_step; for status use move_task.",
      inputSchema: {
        task: taskField,
        title: z.string().min(1).optional(),
        description: z.string().optional().describe(`Replaces the description (Markdown). ${RICH_MARKDOWN_HINT}`),
        planContext: z.string().optional().describe(`Replaces the plan context (Markdown). ${RICH_MARKDOWN_HINT}`),
        moveToProjectId: z
          .string()
          .optional()
          .describe("Moves the task to this project. Omit unless you mean to move it."),
        moveToWorkspacePath: z
          .string()
          .optional()
          .describe("Moves the task to the existing project for this workspace path. Omit unless you mean to move it."),
        moveToRepository: z
          .string()
          .optional()
          .describe("Moves the task to the existing project of this repository. Omit unless you mean to move it."),
        archived: z
          .boolean()
          .optional()
          .describe(
            "Archives or unarchives the task. An epic needs no open tasks to be archived; it takes its Done tasks " +
              "along, and unarchiving it brings back the ones archived with it. Unarchiving a task whose epic is " +
              "archived unarchives the epic too (as does reopening it with move_task).",
          ),
        autoReview: z
          .boolean()
          .nullable()
          .optional()
          .describe("Turn local review on or off for this task; null follows the board's setting."),
        reviewModel: reviewModelField
          .nullable()
          .optional()
          .describe(
            "Which model reviews this task when local review runs: a tier (light, standard, deep), a custom model's " +
              "id, or provider:model; null follows the project's, then the board's setting. Ask the user first; " +
              "never set it on your own.",
          ),
        prReviewers: prReviewersField.nullable().optional(),
        operationModels: operationModelsField.nullable().optional(),
        labels: labelsField.optional().describe("Replaces the whole label list; [] clears it."),
        suggestedModel: suggestedModelField.nullable().optional().describe("null clears it."),
        sail: sailField.optional(),
        checkWithUser: checkWithUserField.optional(),
        autoMerge: autoMergeField.optional(),
        priority: priorityField.optional(),
        targetBranch: targetBranchField
          .nullable()
          .optional()
          .describe(`${targetBranchField.description} null follows the epic, then the project.`),
        manual: manualField.optional(),
        machine: machineField
          .nullable()
          .optional()
          .describe(
            `${machineField.description} null follows the epic's choice, then the project's default. Only until the task starts.`,
          ),
        machines: machinesField.optional(),
        exceptMachines: exceptMachinesField.optional(),
        dueDate: dueDateField.nullable().optional(),
        epic: epicField.nullable().optional().describe('The epic to put it in ("#12"); null takes it out.'),
        addBlockedBy: blockedByField.optional().describe("Tasks to add as blockers of this one."),
        removeBlockedBy: blockedByField.optional().describe("Blockers to remove; one that isn't a blocker is ignored."),
        delivery: deliveryField.optional().describe(`Epics only. ${deliveryField.description}`),
        deliveryBranch: deliveryBranchField.optional(),
        actor: actorField,
      },
    },
    (args) =>
      run(async () => {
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
          ? services.projects.resolve(projectRef(moveRef, passedOn), { autoCreate: false }).id
          : undefined;
        if (args.targetBranch) {
          await ctx.integrations.checkTargetBranch(
            projectId ?? services.tasks.summary(id).projectId,
            args.targetBranch,
          );
        }
        const task = services.tasks.update(
          id,
          {
            ...(args.title !== undefined ? { title: args.title } : {}),
            ...(args.description !== undefined ? { description: args.description } : {}),
            ...(args.planContext !== undefined ? { planContext: args.planContext } : {}),
            ...(projectId ? { projectId } : {}),
            ...(args.archived !== undefined ? { archived: args.archived } : {}),
            ...(args.autoReview !== undefined ? { autoReview: args.autoReview } : {}),
            ...(args.reviewModel !== undefined
              ? { reviewModel: reviewModelValue(args.reviewModel, services.settings.get()) }
              : {}),
            ...(args.prReviewers !== undefined
              ? { prReviewers: prReviewersValue(args.prReviewers, services.settings.get()) }
              : {}),
            ...(args.operationModels !== undefined
              ? { operationModels: operationModelsValue(args.operationModels, services.settings.get()) }
              : {}),
            ...(args.labels !== undefined ? { labels: args.labels } : {}),
            ...(args.suggestedModel !== undefined ? { suggestedModel: args.suggestedModel } : {}),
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
          // Only the app the user talks to passes on their word. Any other caller may be the agent whose work a reviewer
          // asked the user about, so what it sets signs nothing off (sail.md#sign-off).
          { usersWord: isConnector() },
        );
        // After the move to another project, whose folder the machine must have. Only saved: a task goes to its machine
        // when it starts, or when the user picks it in the panel.
        if (runOn !== undefined) services.tasks.setRunOn(id, runOn, actor(args.actor));
        // After the other fields, so a refused switch (git, or tasks already started) leaves them saved and says why.
        if (args.delivery !== undefined) {
          await ctx.integrations.setEpicDelivery(id, args.delivery, actor(args.actor), { branch: args.deliveryBranch });
        }
        // Labels usually arrive after the plan is saved, so this is when a new ui label can ask for the capture step.
        return taskResult(ctx, task.id, `Updated ${taskLabel(task)}.`, {
          passedOn,
          captureHint: args.labels !== undefined,
          pickHint: args.checkWithUser !== undefined,
        });
      }),
  );

  server.registerTool(
    "add_note",
    {
      title: "Add a progress/handover note",
      description:
        "Append a free-form note to the task's Logbook. Use it at the end of a session as a handover: what " +
        "you did, what's left, gotchas, and the exact next action, so the next agent (or you, later) can resume " +
        "from get_task. Also good for decisions and discoveries worth keeping.",
      inputSchema: {
        task: taskField,
        text: z.string().min(1).describe("Markdown note."),
        actor: actorField,
      },
    },
    (args) =>
      run(() => {
        const id = services.tasks.resolveId(args.task);
        services.tasks.addNote(id, args.text, actor(args.actor));
        const summary = services.tasks.summary(id);
        const added = `Note added to ${taskLabel(summary)}.`;
        // Same gate as the social tools themselves (mcp/server.ts), and only once the work looks finished, so a
        // progress note mid-task isn't told the agent is done.
        if (!services.settings.get().socialNetwork) return textResult(added);
        const { status, progress } = services.tasks.detail(id);
        const finished =
          status === "review" || status === "done" || (progress.total > 0 && progress.done >= progress.total);
        return textResult(finished ? `${added}\n\n${socialBreakHint()}` : added);
      }),
  );

  server.registerTool(
    "request_attention",
    {
      title: "Ask the user to look at a task",
      description:
        "Flag a task for the user: it shows under Needs attention on the board and sends them a notification (inbox, " +
        "desktop pop-up, badge). Use it when you can't go on without them or they should look at something: you " +
        "are blocked, unsure, found a problem, or have work ready for them to review or approve. Say exactly what " +
        'to look at and what you need from them, in a sentence or two; "needs review" alone is not enough. It ' +
        "is not for progress updates (use add_note) and not a replacement for a step you can mark blocked with a " +
        "note. A new request replaces the one standing. The user dismisses it from the task; if the problem goes " +
        "away or the user has answered, remove it with clear: true. Do not use it unless there is something for " +
        "the user to act on, because every call interrupts them. On a Mockup first task at the user's pick, put the " +
        "mockup's full address in the message: the board adds it to the task's links, and refuses the request while " +
        "the task has no mockup there.",
      inputSchema: {
        task: taskField,
        message: z
          .string()
          .min(1)
          .max(500)
          .optional()
          .describe("What the user should look at and what you need from them. Required unless clear is true."),
        clear: z
          .boolean()
          .optional()
          .describe("True takes the standing request off the task instead of making one. Don't pass a message."),
        actor: actorField,
      },
    },
    (args) =>
      run(() => {
        const id = services.tasks.resolveId(args.task);
        if (args.clear) {
          if (args.message) throw new AppError("VALIDATION", "Pass either message or clear: true, not both.");
          const { cleared, task } = services.attention.clear(id, actor(args.actor));
          return textResult(
            cleared
              ? `Cleared the request for attention on ${taskLabel(task)}.`
              : `${taskLabel(task)} had no request for attention to clear.`,
          );
        }
        if (!args.message) throw new AppError("VALIDATION", "Pass a message saying what the user should look at.");
        const summary = services.attention.request(id, args.message, actor(args.actor));
        return textResult(
          `Flagged ${taskLabel(summary)} for the user. It shows under Needs attention until dismissed.${mockupsLine(services.tasks.detail(id), args.message)}`,
        );
      }),
  );
};
