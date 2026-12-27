import { Machine, MachineFixProgress, ProviderLimits } from "@repo/contracts";
import type { Hono } from "hono";
import { z } from "zod";
import type { AppContext } from "../../app.ts";
import { DEMO_CORTEX_UPDATES, demoCortexUpdate } from "../../dev/cortexUpdateDemo.ts";
import { handle, noContent, parseBody } from "../respond.ts";

const DemoReport = Machine.pick({
  logins: true,
  pushes: true,
  t3: true,
  os: true,
  kind: true,
  readiness: true,
  fixes: true,
})
  .partial()
  .nullable();

/**
 * /api/demo: stands in for what a machine, a provider's CLI or GitHub's releases would say, so the sandbox can show the
 * Fleet card's, Plan limits' and a new version's states without a machine, a login or a release for each. Registered only when the sandbox sets `demo` in the
 * config.
 */
export function registerDemoRoutes(app: Hono, { integrations, server }: AppContext): void {
  // Lays what a machine reports over what it said (its logins, pushes, readiness, the ssh check), so the Fleet
  // page's states show without a machine in each; null clears it. Not validated beyond the shape: it is the sandbox's.
  app.put(
    "/api/demo/fleet/:id/report",
    handle(async (c) => {
      const report = await parseBody(c, DemoReport);
      return c.json(integrations.fleet.demoReport(c.req.param("id") ?? "", report));
    }),
  );
  // What the card's Fix shows for a machine (running, done, failed), with no machine to run it; null clears it.
  app.put(
    "/api/demo/fleet/:id/fixes",
    handle(async (c) => {
      const { fixes } = await parseBody(c, z.object({ fixes: z.array(MachineFixProgress).nullable() }));
      integrations.machineFixes.demo(c.req.param("id") ?? "", fixes);
      return noContent(c);
    }),
  );
  // What the Stats page's Plan limits show, in place of the CLIs' answers (each state without a login in each); null
  // reads the CLIs again.
  app.put(
    "/api/demo/provider-limits",
    handle(async (c) => {
      const { providers } = await parseBody(c, z.object({ providers: z.array(ProviderLimits).nullable() }));
      integrations.demoProviderLimits(providers);
      return noContent(c);
    }),
  );
  // What Settings → Cortex says of new versions, as on each kind of host; null is the truth, a build from source.
  app.put(
    "/api/demo/cortex-update",
    handle(async (c) => {
      const { example } = await parseBody(c, z.object({ example: z.enum(DEMO_CORTEX_UPDATES).nullable() }));
      server?.updates()?.demo(example && demoCortexUpdate(example, Date.now()));
      return noContent(c);
    }),
  );
}
