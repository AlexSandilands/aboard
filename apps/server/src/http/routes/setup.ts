import { SETUP_PATH } from "@repo/contracts";
import type { Hono } from "hono";
import type { AppContext } from "../../app.ts";
import { setupStatus } from "../../services/setup.ts";
import { handle } from "../respond.ts";

/** What of the setup guide is there already (docs/features/setup-guide.md). */
export function registerSetupRoutes(app: Hono, ctx: AppContext): void {
  if (ctx.config.role !== "cortex") return;
  app.get(
    SETUP_PATH,
    handle((c) => {
      const status = setupStatus(ctx);
      // `gh` is signed in at a terminal, which nothing tells of: the answer that changes goes to the open pages.
      if (status.github !== "done") ctx.integrations.lookAgainAtGh();
      return c.json(status);
    }),
  );
}
