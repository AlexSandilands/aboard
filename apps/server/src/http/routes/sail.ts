import {
  DeleteSailRunsInput,
  DismissHintInput,
  ResumeAutoPauseInput,
  ListSailRunsQuery,
  SAIL_ORCHESTRATE,
  SetOrchestrateMachineInput,
  UpdateSailEngineInput,
  UpdateSailLimitsInput,
  UpdateSailSettingInput,
} from "@repo/contracts";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { AppContext } from "../../app.ts";
import { orchestrateState, requestOrchestrateRun } from "../../sail/automations/orchestrate.ts";
import { AppError } from "../../errors.ts";
import { actorOf, handle, idParam, parseBody, parseQuery } from "../respond.ts";

const automationParam = (c: Context): string => c.req.param("automation") ?? "";
const epicParam = (c: Context): string => c.req.param("epicId") ?? "";

/**
 * /api/sail: engine settings, pause, per-scope switches and run history. REST only: there is deliberately no
 * MCP tool for any of this, so agents can't turn Sail on or lift its limits (docs/decisions/0008-autopilot-engine.md).
 * Retrying a run is the exception (retry_sail_run): it lifts no limit, since the engine still decides.
 * Dismissing a run's flag is REST only: it is the user's call that they have dealt with it.
 */
export function registerSailRoutes(app: Hono, { services, integrations, config }: AppContext): void {
  const sail = services.sail;

  app.get(
    "/api/sail",
    handle((c) => c.json(sail.overview())),
  );
  app.patch(
    "/api/sail/engine",
    handle(async (c) => c.json(sail.updateEngine(await parseBody(c, UpdateSailEngineInput)))),
  );
  // Connected machines' own Sail: their limits, and whether the board's latest settings reached them.
  app.get(
    "/api/sail/fleet",
    handle((c) => c.json(integrations.sailSync.machines())),
  );
  app.put(
    "/api/sail/fleet/:id/limits",
    handle(async (c) => c.json(sail.setMachineLimits(idParam(c), await parseBody(c, UpdateSailLimitsInput)))),
  );
  app.post(
    "/api/sail/pause",
    handle((c) => c.json(sail.setPaused(true))),
  );
  app.post(
    "/api/sail/resume",
    handle((c) => c.json(sail.setPaused(false))),
  );

  // Registered before the scope routes: every set switch at every scope, for the Where it runs widget.
  app.get(
    "/api/sail/modes",
    handle((c) => c.json(sail.modes())),
  );
  app.get(
    "/api/sail/board",
    handle((c) => c.json(sail.scope("board", null))),
  );
  app.put(
    "/api/sail/board/:automation",
    handle(async (c) =>
      c.json(sail.setScope("board", null, automationParam(c), await parseBody(c, UpdateSailSettingInput))),
    ),
  );
  app.get(
    "/api/sail/projects/:id",
    handle((c) => c.json(sail.scope("project", idParam(c)))),
  );
  app.put(
    "/api/sail/projects/:id/:automation",
    handle(async (c) =>
      c.json(sail.setScope("project", idParam(c), automationParam(c), await parseBody(c, UpdateSailSettingInput))),
    ),
  );

  /** Why the machine Orchestrate runs on from a cloud server can't take it now. */
  const waitOf = (projectId: string) =>
    integrations.sailPlaces().find((p) => p.automation === SAIL_ORCHESTRATE && p.projectId === projectId)?.wait ?? null;

  // Orchestrate in one project, and Run now. The request publishes sail.changed, which starts a pass a second
  // later; the pass started here doesn't wait for that.
  app.get(
    "/api/sail/orchestrate/:id",
    handle((c) => c.json(orchestrateState(services, idParam(c), new Date(), waitOf(idParam(c))))),
  );
  app.post(
    "/api/sail/orchestrate/:id/run",
    handle((c) => {
      const state = requestOrchestrateRun(services, idParam(c), new Date(), waitOf(idParam(c)));
      integrations.sailPass();
      return c.json(state, 202);
    }),
  );

  // Where work without a task runs on a cloud server, and Orchestrate's own machine there (docs/features/cortex.md#work-without-a-task).
  app.get(
    "/api/sail/places",
    handle((c) => c.json(integrations.sailPlaces())),
  );
  app.put(
    "/api/sail/orchestrate/:id/machine",
    handle(async (c) => {
      if (config.role !== "cortex") {
        throw new AppError(
          "VALIDATION",
          "This board runs Orchestrate itself: only a board in the cloud has a machine do it",
        );
      }
      const { machineId } = await parseBody(c, SetOrchestrateMachineInput);
      services.workPlaces.setOrchestrateMachine(idParam(c), machineId);
      integrations.sailPass();
      return c.body(null, 204);
    }),
  );

  // The digest of what changed (docs/features/sail.md#automations). Registered before /:id/read.
  app.get(
    "/api/sail/digests",
    handle((c) => c.json(services.digests.list())),
  );
  app.post(
    "/api/sail/digests",
    handle(async (c) => {
      const started = await integrations.generateDigest();
      // 202: an agent is writing it, and the digest arrives with sail.changed.
      return c.json(started, started.digest ? 201 : 202);
    }),
  );
  app.post(
    "/api/sail/digests/:id/read",
    handle((c) => c.json(services.digests.markRead(idParam(c)))),
  );

  // An epic's switches: only for an epic in that project, anything else is not found.
  app.get(
    "/api/sail/projects/:id/epics/:epicId",
    handle((c) => c.json(sail.scope("epic", epicParam(c), idParam(c)))),
  );
  app.put(
    "/api/sail/projects/:id/epics/:epicId/:automation",
    handle(async (c) =>
      c.json(
        sail.setScope("epic", epicParam(c), automationParam(c), await parseBody(c, UpdateSailSettingInput), idParam(c)),
      ),
    ),
  );

  app.get(
    "/api/sail/runs",
    handle((c) => {
      const query = parseQuery(
        c,
        z.object({
          taskId: z.string().min(1).optional(),
          projectId: z.string().min(1).optional(),
          limit: z.coerce.number().int().min(1).max(200).optional(),
        }),
      );
      if (query.taskId) {
        return c.json(sail.runsForTask(services.tasks.resolveId(query.taskId), query.limit));
      }
      if (query.projectId) {
        const project = services.projects.get(query.projectId);
        return c.json(sail.runsForProject(project.id, query.limit));
      }
      throw new AppError("VALIDATION", "Pass taskId or projectId");
    }),
  );
  // An automation's week, for its This week section and its hints.
  app.get(
    "/api/sail/automations/:automation/week",
    handle((c) => c.json(sail.week(automationParam(c)))),
  );
  app.post(
    "/api/sail/hints/dismiss",
    handle(async (c) => {
      sail.dismissHint((await parseBody(c, DismissHintInput)).id);
      return c.body(null, 204);
    }),
  );
  // Resuming an automation that paused itself in a project: the user has looked at why it kept failing.
  app.post(
    "/api/sail/auto-pauses/resume",
    handle(async (c) => {
      const { automation, projectId } = await parseBody(c, ResumeAutoPauseInput);
      sail.resumeAutoPause(automation, projectId);
      integrations.sailPass();
      return c.body(null, 204);
    }),
  );
  // The run history page: filtered, keyset-paged. The route above stays as it was for its callers.
  app.get(
    "/api/sail/runs/history",
    handle((c) => c.json(sail.history(parseQuery(c, ListSailRunsQuery)))),
  );
  // The user deleting history by hand; nothing deletes runs by itself. `preview` counts and deletes nothing.
  app.post(
    "/api/sail/runs/delete",
    handle(async (c) => c.json(sail.deleteRuns(await parseBody(c, DeleteSailRunsInput)))),
  );
  app.post(
    "/api/sail/runs/:id/retry",
    handle((c) => c.json(sail.retry(idParam(c), actorOf(c)))),
  );
  app.post(
    "/api/sail/runs/:id/dismiss",
    handle((c) => c.json(sail.dismiss(idParam(c), actorOf(c)))),
  );
}
