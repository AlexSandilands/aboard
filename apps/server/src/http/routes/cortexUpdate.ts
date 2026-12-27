import { CORTEX_UPDATE_PATH, CortexUpdateQuery } from "@repo/contracts";
import type { Hono } from "hono";
import type { AppContext } from "../../app.ts";
import { AppError } from "../../errors.ts";
import { ownerOnlyTo } from "../publicGuard.ts";
import { handle, parseQuery } from "../respond.ts";

/**
 * Whether a newer version of Cortex is out (docs/features/cortex.md#new-versions). The same at every board's address, and
 * only for the owner at a device that can manage Cortex (managePaths.ts), as the page that shows it is. Reading it asks
 * GitHub nothing; it only waits for an answer that is on its way, which is when the checks were just switched on.
 */
export function registerCortexUpdateRoutes(app: Hono, { config, server }: AppContext): void {
  if (!server || config.role !== "cortex") return;
  app.use(CORTEX_UPDATE_PATH, ownerOnlyTo("see whether a new version of Cortex is out"));
  app.get(
    CORTEX_UPDATE_PATH,
    handle(async (c) => {
      const updates = server.updates();
      if (!updates) throw new AppError("NOT_FOUND", "This server doesn't look for new versions");
      const { insiders } = parseQuery(c, CortexUpdateQuery);
      await updates.settled();
      return c.json(updates.state({ insiders: insiders === "1" }));
    }),
  );
}
