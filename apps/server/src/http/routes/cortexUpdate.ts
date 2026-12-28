import {
  CORTEX_BUSY_PATH,
  CORTEX_UPDATE_PATH,
  type CortexBusyReply,
  type CortexUpdate,
  CortexUpdateQuery,
  StartCortexUpdateInput,
} from "@repo/contracts";
import type { Hono } from "hono";
import type { AppContext } from "../../app.ts";
import { startDemoUpdate } from "../../dev/cortexUpdateDemo.ts";
import { AppError } from "../../errors.ts";
import { ownerOnlyTo } from "../publicGuard.ts";
import type { ReleaseCheck } from "../../integrations/updateCheck.ts";
import { handle, noContent, parseBody, parseQuery } from "../respond.ts";

/**
 * Whether a newer version of Cortex is out (docs/features/cortex.md#new-versions). The same at every board's address, and
 * only for the owner at a device that can manage Cortex (managePaths.ts), as the page that shows it is. Reading it asks
 * GitHub nothing; it only waits for an answer that is on its way, which is when the checks were just switched on. Where Cortex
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
  app.use(CORTEX_UPDATE_PATH, ownerOnlyTo("see whether a new version of Cortex is out, or install it"));
  app.get(
    CORTEX_UPDATE_PATH,
    handle(async (c) => {
      const updates = server.updates();
      if (!updates) throw new AppError("NOT_FOUND", "This server doesn't look for new versions");
      const { insiders } = parseQuery(c, CortexUpdateQuery);
      await updates.settled();
      return c.json(answer(updates.state({ insiders: insiders === "1" })));
    }),
  );
  const answer = (check: ReleaseCheck | CortexUpdate): CortexUpdate => {
    const updater = server.updater();
    return {
      updatesItself: updater?.available ?? false,
      progress: updater?.progress() ?? null,
      outcome: updater?.outcome() ?? null,
      ...check,
    };
  };
  app.post(
    CORTEX_UPDATE_PATH,
    handle(async (c) => {
      const { version } = await parseBody(c, StartCortexUpdateInput);
      const updates = server.updates();
      const updater = server.updater();
      if (!updates || !updater) throw new AppError("NOT_FOUND", "This server doesn't look for new versions");
      // Only what GitHub's list has, never a version someone made up: its files are downloaded and run.
      const offered = [false, true]
        .map((insiders) => updates.state({ insiders }))
        .find((s) => s.release?.version === version);
      if (!offered)
        throw new AppError("CONFLICT", `Version ${version} isn't offered any more. Look at the page again.`);
      const example = updates.example();
      if (example) updates.demo(startDemoUpdate(example, version));
      else updater.begin(version);
      return c.json(answer(example ? updates.state() : offered));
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
