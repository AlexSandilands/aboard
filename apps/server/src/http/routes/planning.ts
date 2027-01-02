import { PlanningOptionsQuery, StartPlanningSessionInput, StartPlanningThreadInput } from "@repo/contracts";
import type { Hono } from "hono";
import type { AppContext } from "../../app.ts";
import { ownerOnlyTo } from "../publicGuard.ts";
import { actorOf, handle, idParam, parseBody, parseQuery } from "../respond.ts";

/**
 * /api/projects/:id/planning: one planning session for several of a project's tasks, on a machine (ADR 0064). The owner's
 * alone: it starts an agent on their machine, on tasks they may not have approved.
 */
export function registerPlanningRoutes(app: Hono, { integrations }: AppContext): void {
  const { planning } = integrations;
  app.use("/api/projects/:id/planning/*", ownerOnlyTo("start a planning session"));
  app.get(
    "/api/projects/:id/planning/t3-options",
    handle(async (c) => c.json(await planning.t3Options(idParam(c), parseQuery(c, PlanningOptionsQuery).machineId))),
  );
  app.get(
    "/api/projects/:id/planning/session-options",
    handle(async (c) =>
      c.json(await planning.sessionOptions(idParam(c), parseQuery(c, PlanningOptionsQuery).machineId)),
    ),
  );
  app.post(
    "/api/projects/:id/planning/t3-threads",
    handle(async (c) => {
      const id = idParam(c);
      const input = await parseBody(c, StartPlanningThreadInput);
      return c.json(await planning.startThread(id, input, actorOf(c)), 201);
    }),
  );
  app.post(
    "/api/projects/:id/planning/sessions",
    handle(async (c) => {
      const id = idParam(c);
      const input = await parseBody(c, StartPlanningSessionInput);
      return c.json(await planning.startSession(id, input, actorOf(c)), 201);
    }),
  );
}
