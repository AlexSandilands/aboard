import {
  CORTEX_BUSY_PATH,
  CORTEX_UPDATE_CHECK_PATH,
  CORTEX_UPDATE_PATH,
  type CortexBusyReply,
  CortexUpdateQuery,
  StartCortexUpdateInput,
} from "@repo/contracts";
import type { Hono } from "hono";
import type { AppContext } from "../../app.ts";
import { ownerOnlyTo } from "../publicGuard.ts";
import { checkCortexUpdate, cortexUpdate, startCortexUpdate } from "../../updates/ask.ts";
import { handle, noContent, parseBody, parseQuery } from "../respond.ts";

/**
 * Whether a newer version of Cortex is out (docs/features/cortex.md#new-versions). The same at every board's address, and
 * only for the owner at a device that can manage Cortex (managePaths.ts), as the page that shows it is. Reading it asks
 * GitHub nothing; it only waits for an answer that is on its way, which is when the checks were just switched on. Check now
 * asks, at most once a minute however often it is pressed. Where Cortex
 * can update itself (ADR 0057), POST starts that and DELETE cancels it; the page follows it by reading this again.
 */
export function registerCortexUpdateRoutes(app: Hono, { config, server }: AppContext): void {
  if (!server || config.role !== "cortex") return;
  // The desktop app's, which is no browser and only shows it: it names no board.
  app.get(
    CORTEX_BUSY_PATH,
    handle((c) => {
      const updater = server.updater();
      return c.json({ busy: updater?.busy() ?? null, work: updater?.work() ?? 0 } satisfies CortexBusyReply);
    }),
  );
  for (const path of [CORTEX_UPDATE_PATH, CORTEX_UPDATE_CHECK_PATH]) {
    app.use(path, ownerOnlyTo("see whether a new version of Cortex is out, or install it"));
  }
  app.get(
    CORTEX_UPDATE_PATH,
    handle(async (c) => {
      const { insiders } = parseQuery(c, CortexUpdateQuery);
      return c.json(await cortexUpdate(server, { insiders: insiders === "1" }));
    }),
  );
  app.post(
    CORTEX_UPDATE_CHECK_PATH,
    handle(async (c) => {
      const { insiders } = parseQuery(c, CortexUpdateQuery);
      return c.json(await checkCortexUpdate(server, { insiders: insiders === "1" }));
    }),
  );
  app.post(
    CORTEX_UPDATE_PATH,
    handle(async (c) => {
      const { version } = await parseBody(c, StartCortexUpdateInput);
      return c.json(startCortexUpdate(server, version));
    }),
  );
  app.delete(
    CORTEX_UPDATE_PATH,
    handle((c) => {
      const updates = server.updates();
      const example = updates?.example();
      if (example) updates?.demo({ ...example, progress: null });
      else server.updater()?.cancel();
      return noContent(c);
    }),
  );
}
