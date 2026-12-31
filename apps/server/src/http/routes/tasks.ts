import {
  type PlannedPicks,
  SetRunOnInput,
  type AddLinkResult,
  AttentionDismissalInput,
  type DeleteTasksResult,
  TaskRefsInput,
  CloseTaskInput,
  CreateTaskInput,
  HandOverInput,
  LinkInput,
  MoveTaskInput,
  PlanInput,
  ReassignInput,
  ReleaseInput,
  SetDeliveryInput,
  SignOffInput,
  StartCustomHandoffInput,
  StartSessionInput,
  StartT3ThreadInput,
  TaskStatusInput,
  UpdateTaskInput,
  ACTOR_HEADER,
  RunOn,
} from "@repo/contracts";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { AppContext } from "../../app.ts";
import { ownerAtBrowser } from "../caller.ts";
import { ownerOnlyTo } from "../publicGuard.ts";
import { actorOf, handle, noContent, parseBody, parseQuery, queryFlag, idParam } from "../respond.ts";

const TaskListQuery = z.object({
  projectId: z.string().optional(),
  status: TaskStatusInput.optional(),
  q: z.string().optional(),
  /** Comma-separated; tasks with any of them. */
  labels: z.string().optional(),
  includeArchived: queryFlag,
  attention: queryFlag,
});

const DescriptionSearchQuery = z.object({ q: z.string().max(1000), includeArchived: queryFlag });

const DeleteTaskQuery = z.object({ withTasks: queryFlag });

/** A custom hand-off's id: the launch options then start on its model, for the dialog it opens. */
const LaunchOptionsQuery = z.object({
  handoff: z.string().trim().min(1).optional(),
  /** Where the window's strip puts a session that writes code on a started task: a machine's id, or `here`. */
  on: RunOn.optional(),
});
const launchOptionsArgs = (query: z.infer<typeof LaunchOptionsQuery>): [string | undefined, string | undefined] => [
  query.handoff,
  query.on,
];
const MoveQuery = z.object({ to: RunOn, kind: z.enum(["t3", "session"]).default("session") });

/** /api/tasks — task cards, plan replacement, phases, links and notes scoped to a task. */
export function registerTaskRoutes(app: Hono, { services, integrations }: AppContext): void {
  const taskId = (c: Context) => services.tasks.resolveId(idParam(c));
  /** Only the owner at a browser changes where a started task goes: an agent on this computer may call here too. */
  const byUser = ownerAtBrowser;
  const deleteTasks = (refs: readonly string[], opts: { withTasks?: boolean }, actor: string): DeleteTasksResult => {
    const ids = refs.map((ref) => services.tasks.resolveId(ref));
    return { deleted: services.tasks.delete(ids, opts, actor) };
  };

  app.get(
    "/api/tasks",
    handle((c) => {
      const q = parseQuery(c, TaskListQuery);
      return c.json(
        services.tasks.summaries({
          projectId: q.projectId,
          status: q.status,
          query: q.q,
          ...(q.labels ? { labels: q.labels.split(",").filter((l) => l.trim()) } : {}),
          includeArchived: q.includeArchived,
          attentionOnly: q.attention,
        }),
      );
    }),
  );
  // What the board's own search can't see: the page has no descriptions (saved-views.md#descriptions). Registered before
  // /api/tasks/:id, like the trash.
  app.get(
    "/api/tasks/search",
    handle((c) => {
      const { q, includeArchived } = parseQuery(c, DescriptionSearchQuery);
      return c.json(services.tasks.searchDescriptions(q, { includeArchived }));
    }),
  );
  // Handing a task to a connected machine and taking it back (fleet.md#held-tasks).
  app.post(
    "/api/tasks/:id/hold",
    handle(async (c) => {
      const { machineId, approving } = await parseBody(c, HandOverInput);
      // Its machine may start it at once, so handing it over by hand is a start.
      services.approvals.start(taskId(c), { seen: approving, machineId });
      return c.json(await integrations.fleetSync.handOver(taskId(c), machineId, actorOf(c)));
    }),
  );
  app.delete(
    "/api/tasks/:id/hold",
    handle(async (c) =>
      c.json(await integrations.fleetSync.release(taskId(c), await parseBody(c, ReleaseInput), actorOf(c))),
    ),
  );
  app.post(
    "/api/tasks",
    handle(async (c) => {
      const input = await parseBody(c, CreateTaskInput);
      const actor = c.req.header(ACTOR_HEADER)?.trim() || input.actor || actorOf(c);
      if (input.targetBranch) await integrations.checkTargetBranch(input.projectId, input.targetBranch);
      const task = services.tasks.create({ ...input, actor });
      if (task.import?.status === "pending") integrations.startImport(task.id);
      return c.json(task, 201);
    }),
  );
  // The trash (task-lifecycle.md#deleting). Registered before /api/tasks/:id so "trash" isn't read as a task id.
  app.get(
    "/api/tasks/trash",
    handle((c) => c.json(services.tasks.trash())),
  );
  app.post(
    "/api/tasks/bulk-delete",
    handle(async (c) => {
      const input = await parseBody(c, TaskRefsInput);
      return c.json(deleteTasks(input.tasks, {}, actorOf(c)));
    }),
  );
  app.post(
    "/api/tasks/restore",
    handle(async (c) => {
      const input = await parseBody(c, TaskRefsInput);
      return c.json({ restored: services.tasks.restore(input.tasks, actorOf(c)) });
    }),
  );
  app.post(
    "/api/tasks/trash/purge",
    handle(async (c) => {
      const input = await parseBody(c, TaskRefsInput);
      services.tasks.purge(input.tasks, actorOf(c));
      return noContent(c);
    }),
  );
  app.get(
    "/api/tasks/:id",
    handle((c) => c.json(services.tasks.detail(taskId(c)))),
  );
  app.patch(
    "/api/tasks/:id",
    handle(async (c) => {
      const id = taskId(c);
      const input = await parseBody(c, UpdateTaskInput);
      if (input.targetBranch) {
        const projectId = input.projectId ?? services.tasks.summary(id).projectId;
        await integrations.checkTargetBranch(projectId, input.targetBranch);
      }
      return c.json(services.tasks.update(id, input, actorOf(c), { byUser: byUser(c) }));
    }),
  );
  // The user's sign-off on what PR reviewers asked them to settle (sail.md#sign-off): never an agent's, not even on this
  // computer, as it may be the one whose work waits for it.
  app.post(
    "/api/tasks/:id/sign-off",
    ownerOnlyTo("sign off what a reviewer asks"),
    handle(async (c) => {
      const { requests } = await parseBody(c, SignOffInput);
      return c.json(services.tasks.signOff(taskId(c), requests, actorOf(c)));
    }),
  );
  app.delete(
    "/api/tasks/:id",
    handle((c) => {
      const { withTasks } = parseQuery(c, DeleteTaskQuery);
      return c.json(deleteTasks([taskId(c)], { withTasks }, actorOf(c)));
    }),
  );
  // Taking a started task back from its machine, to carry on here (fleet.md#pulling-a-task-back).
  app.post(
    "/api/tasks/:id/pull-back",
    handle(async (c) =>
      c.json(await integrations.fleetSync.pullBack(taskId(c), await parseBody(c, ReleaseInput), actorOf(c))),
    ),
  );
  // Moving a started task from the machine holding it to another, which needn't be reachable (fleet.md#reassigning-a-task).
  app.post(
    "/api/tasks/:id/reassign",
    handle(async (c) => {
      const { machineId } = await parseBody(c, ReassignInput);
      return c.json(await integrations.fleetSync.reassign(taskId(c), machineId, actorOf(c)));
    }),
  );
  // Where the task runs (fleet.md#choosing-the-machine): set until it starts, by the user only. A pick
  // made for a task that started with no machine (`handOver`) puts it there at once.
  app.put(
    "/api/tasks/:id/run-on",
    handle(async (c) => {
      const { runOn, handOver, approving } = await parseBody(c, SetRunOnInput);
      return c.json(await integrations.chooseRunOn(taskId(c), runOn, actorOf(c), handOver ? { approving } : undefined));
    }),
  );
  app.put(
    "/api/tasks/:id/delivery",
    handle(async (c) => {
      const id = taskId(c);
      const input = await parseBody(c, SetDeliveryInput);
      return c.json(
        await integrations.setEpicDelivery(id, input.delivery, actorOf(c), { branch: input.branch, byUser: byUser(c) }),
      );
    }),
  );
  app.get(
    "/api/tasks/:id/t3-launch-options",
    handle(async (c) =>
      c.json(await integrations.t3LaunchOptions(taskId(c), ...launchOptionsArgs(parseQuery(c, LaunchOptionsQuery)))),
    ),
  );
  // Whether a started task can move to another machine for a session that writes code, asked as the strip's pick
  // changes; the launch asks again.
  app.get(
    "/api/tasks/:id/move",
    handle(async (c) => {
      const { to, kind } = parseQuery(c, MoveQuery);
      return c.json(await integrations.moveCheck(taskId(c), to, kind));
    }),
  );
  // Where a task on Any machine would go if it started now, or why no machine can take it (fleet.md#any-machine).
  app.get(
    "/api/tasks/:id/machine-pick",
    handle((c) => c.json({ pick: integrations.machinePickNow(taskId(c)) })),
  );
  // The same for every Planned task that has one: a board shows them on its cards, and asks once for them all.
  app.get(
    "/api/machine-picks",
    handle((c) => c.json({ picks: integrations.machinePicksNow() } satisfies PlannedPicks)),
  );
  // Why Sail isn't starting a Planned task flagged for it (sail.md#why-a-task-isnt-starting).
  app.get(
    "/api/tasks/:id/not-starting",
    handle((c) => c.json({ notStarting: integrations.whyNotStarting(taskId(c)) })),
  );
  app.post(
    "/api/tasks/:id/t3-thread",
    handle(async (c) => {
      const id = taskId(c);
      const input = await parseBody(c, StartT3ThreadInput);
      return c.json(await integrations.startT3Thread(id, input, actorOf(c)), 201);
    }),
  );
  app.get(
    "/api/tasks/:id/session-launch-options",
    handle(async (c) =>
      c.json(
        await integrations.sessionLaunchOptions(taskId(c), ...launchOptionsArgs(parseQuery(c, LaunchOptionsQuery))),
      ),
    ),
  );
  app.post(
    "/api/tasks/:id/sessions",
    handle(async (c) => {
      const id = taskId(c);
      const input = await parseBody(c, StartSessionInput);
      return c.json(await integrations.startSession(id, input, actorOf(c)), 201);
    }),
  );
  // A custom hand-off started without its dialog: the saved prompt, model and workspace (customHandoff.ts).
  app.post(
    "/api/tasks/:id/custom-handoffs/:handoffId",
    handle(async (c) => {
      const id = taskId(c);
      const input = await parseBody(c, StartCustomHandoffInput);
      return c.json(await integrations.startCustomHandoff(id, c.req.param("handoffId") ?? "", input, actorOf(c)), 201);
    }),
  );
  app.post(
    "/api/tasks/:id/import/retry",
    handle((c) => {
      const id = taskId(c);
      services.imports.retry(id, actorOf(c));
      integrations.startImport(id);
      return c.json(services.tasks.summary(id));
    }),
  );
  app.post(
    "/api/tasks/:id/move",
    handle(async (c) => c.json(services.tasks.move(taskId(c), await parseBody(c, MoveTaskInput), actorOf(c)))),
  );
  app.post(
    "/api/tasks/:id/close",
    handle(async (c) => {
      const id = taskId(c);
      const { resolution, byTask } = await parseBody(c, CloseTaskInput);
      const byTaskId = byTask ? services.tasks.resolveId(byTask) : undefined;
      return c.json(services.tasks.close(id, { resolution, ...(byTaskId ? { byTaskId } : {}) }, actorOf(c)));
    }),
  );
  app.put(
    "/api/tasks/:id/plan",
    handle(async (c) => c.json(services.plans.setPlan(taskId(c), await parseBody(c, PlanInput), actorOf(c)))),
  );
  app.post(
    "/api/tasks/:id/phases",
    handle(async (c) => {
      const body = await parseBody(
        c,
        z.object({ title: z.string().trim().min(1), afterPhaseId: z.string().optional() }),
      );
      return c.json(
        services.plans.addPhase(taskId(c), body.title, actorOf(c), { afterPhaseId: body.afterPhaseId }),
        201,
      );
    }),
  );
  app.post(
    "/api/tasks/:id/links",
    handle(async (c) => {
      const id = taskId(c);
      const { input, warning } = await integrations.resolveLinkInput(await parseBody(c, LinkInput));
      const link: AddLinkResult = services.links.add(id, input, actorOf(c));
      // A session's status is a local file read; show it now rather than at the next poll.
      if (link.kind === "agent_session") void integrations.refreshLink(link.id).catch(() => {});
      // Likewise a PR: its state is one query away, so don't leave the link blank until the next poll.
      if (link.kind === "pr") integrations.prLinked(link.id);
      return c.json(warning ? { ...link, warning } : link, 201);
    }),
  );
  // The task panel is open: read the task's PRs now if they are stale, and poll them hot while it keeps asking.
  app.post(
    "/api/tasks/:id/view",
    handle(async (c) => {
      await integrations.taskViewed(taskId(c));
      return noContent(c);
    }),
  );
  app.post(
    "/api/tasks/:id/notes",
    handle(async (c) => {
      const { text } = await parseBody(c, z.object({ text: z.string().trim().min(1) }));
      return c.json(services.tasks.addNote(taskId(c), text, actorOf(c)), 201);
    }),
  );
  // The user dismissing an agent's request for attention; returns the task either way.
  app.delete(
    "/api/tasks/:id/attention-request",
    handle((c) => c.json(services.attention.clear(taskId(c), actorOf(c)).task)),
  );
  // The user dismissing attention flags and showing them again: one by its reason's key, or with no key all of
  // them. REST only: a flag is how a problem reaches the user, so no agent dismisses one.
  app.post(
    "/api/tasks/:id/attention/dismissals",
    handle(async (c) => {
      const { key } = await parseBody(c, AttentionDismissalInput);
      const id = taskId(c);
      return c.json(
        key ? services.attention.dismiss(id, key, actorOf(c)) : services.attention.dismissAll(id, actorOf(c)),
      );
    }),
  );
  app.delete(
    "/api/tasks/:id/attention/dismissals",
    handle((c) => {
      const { key } = parseQuery(c, AttentionDismissalInput);
      const id = taskId(c);
      return c.json(
        key ? services.attention.restore(id, key, actorOf(c)) : services.attention.restoreAll(id, actorOf(c)),
      );
    }),
  );
}
