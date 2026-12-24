import type { Context, Hono } from "hono";
import type { AppContext } from "../../app.ts";
import { canManage } from "../caller.ts";
import { forbidden } from "../guard.ts";
import { CANT_MANAGE } from "../managePaths.ts";
import { actorOf, handle, idParam } from "../respond.ts";

/**
 * /api/suggestions: agents' suggested changes to prompts and skills, for the user to accept or reject. Agents make
 * them over MCP (suggest_change); deciding is the user's, so there is no MCP tool for it.
 */
export function registerSuggestionRoutes(app: Hono, { services, config }: AppContext): void {
  const { suggestions } = services;
  /** A custom automation's prompt is Sail's, which takes a device that can manage Cortex; a skill is open (ADR 0051). */
  const refused = (c: Context): Response | null =>
    config.role === "cortex" && suggestions.get(idParam(c)).target.kind === "automation" && !canManage(c)
      ? forbidden(c, CANT_MANAGE)
      : null;

  app.get(
    "/api/suggestions",
    handle((c) => c.json(suggestions.list())),
  );
  app.post(
    "/api/suggestions/:id/accept",
    handle((c) => refused(c) ?? c.json(suggestions.accept(idParam(c), actorOf(c)))),
  );
  app.post(
    "/api/suggestions/:id/reject",
    handle((c) => refused(c) ?? c.json(suggestions.reject(idParam(c), actorOf(c)))),
  );
}
