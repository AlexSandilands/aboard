import {
  AgentHarness,
  AskSettingsInput,
  ConnectT3Input,
  FillTimeZoneInput,
  RepairT3AntigravityLinkInput,
  MergePrInput,
  type MergeWarning,
  ResumeMode,
  ResumeSessionInput,
  StatsQuery,
  UpdateSettingsInput,
} from "@repo/contracts";
import type { Hono } from "hono";
import { z } from "zod";
import type { AppContext } from "../../app.ts";
import { AppError } from "../../errors.ts";
import { manualFix } from "../../sail/automations/fixPrs.ts";
import { browseDirectory } from "../../fs.ts";
import { actorOf, handle, noContent, parseBody, parseQuery, idParam } from "../respond.ts";

/** Board snapshot, links, settings, integrations and the folder picker. */
export function registerSystemRoutes(app: Hono, { services, integrations, config }: AppContext): void {
  app.get(
    "/api/board",
    handle((c) => c.json(services.board.snapshot())),
  );

  // Weekly trends: `weeks` is 1 (by day), 4, 12 (default) or 52; `projectIds` (comma-separated; `projectId` for one) limits them to those projects.
  app.get(
    "/api/stats",
    handle(async (c) => {
      const { weeks, projectIds } = parseQuery(c, StatsQuery);
      // What the machines made and used since their last read, when that is a while ago (stats.md#commits).
      await integrations.activity.freshen(projectIds?.length ? projectIds : null);
      return c.json(await services.stats.weekly(weeks, projectIds));
    }),
  );

  app.delete(
    "/api/links/:id",
    handle((c) => {
      services.links.remove(idParam(c), actorOf(c));
      return noContent(c);
    }),
  );
  app.post(
    "/api/links/:id/refresh",
    handle(async (c) => {
      const id = idParam(c);
      services.links.get(id);
      await integrations.refreshLink(id);
      return c.json(services.links.get(id));
    }),
  );
  app.get(
    "/api/links/:id/merge",
    handle((c) => c.json({ busy: integrations.mergeWarning(idParam(c)) } satisfies MergeWarning)),
  );
  app.post(
    "/api/links/:id/merge",
    handle(async (c) => {
      const id = idParam(c);
      const input = await parseBody(c, MergePrInput);
      services.links.get(id);
      await integrations.mergePr(id, input);
      return c.json(services.links.get(id));
    }),
  );

  app.get(
    "/api/links/:id/fix",
    // `harness`: the CLI the fix starts in, as one that picks its own session id is told to link itself.
    handle((c) => {
      const { harness } = parseQuery(c, z.object({ harness: AgentHarness.optional() }));
      return c.json(manualFix(services, idParam(c), (pr) => integrations.prAgentHints(pr), harness));
    }),
  );
  app.get(
    "/api/links/:id/resume-command",
    handle((c) => {
      const { mode } = parseQuery(c, z.object({ mode: ResumeMode.default("resume") }));
      return c.json(integrations.resumeCommand(idParam(c), mode));
    }),
  );
  app.post(
    "/api/links/:id/resume",
    handle(async (c) => c.json(await integrations.resumeSession(idParam(c), await parseBody(c, ResumeSessionInput)))),
  );
  app.get(
    "/api/terminal",
    handle((c) => c.json(integrations.terminalInfo())),
  );
  // Every provider as detected here: CLI, MCP registration, T3 Code and the models scan. `?refresh=1` skips the
  // minute's cache; `?parts=cli` answers with the CLIs and T3 Code only, without the slow MCP checks and scans.
  app.get(
    "/api/providers",
    handle(async (c) => {
      const { refresh, parts } = parseQuery(
        c,
        z.object({ refresh: z.string().optional(), parts: z.enum(["all", "cli"]).optional() }),
      );
      return c.json(await integrations.providers(refresh === "1", parts));
    }),
  );

  // The MCP servers the user set up in one provider's CLI, read from its own list: `{servers: null}` when it can't say.
  app.get(
    "/api/providers/:id/mcp-servers",
    handle(async (c) => {
      const provider = AgentHarness.parse(c.req.param("id"));
      return c.json({ servers: await integrations.userMcpServers(provider) });
    }),
  );

  // Deletes the stray file blocking one link T3 Code makes in an Antigravity profile (a profile hash and a path from the
  // fixed list, never a free path); answers with the broken links left. See docs/features/agent-sessions.md.
  app.post(
    "/api/providers/antigravity/t3-links/repair",
    handle(async (c) =>
      c.json({ t3Links: integrations.repairT3AntigravityLink(await parseBody(c, RepairT3AntigravityLinkInput)) }),
    ),
  );

  // Each enabled provider's plan limits, for the Stats page; `?refresh=1` reads again, at most once a minute.
  app.get(
    "/api/provider-limits",
    handle(async (c) => {
      const { refresh } = parseQuery(c, z.object({ refresh: z.string().optional() }));
      return c.json(await integrations.providerLimits(refresh === "1"));
    }),
  );

  // Asks each CLI which models it lists, for Settings → Agents → Models; `?refresh=1` skips the ten minutes' cache.
  app.get(
    "/api/agent-models",
    handle(async (c) => {
      const { refresh } = parseQuery(c, z.object({ refresh: z.string().optional() }));
      return c.json(await integrations.agentModels(refresh === "1"));
    }),
  );

  app.get(
    "/api/settings",
    handle((c) => c.json(services.settings.get())),
  );
  app.patch(
    "/api/settings",
    handle(async (c) => {
      const input = await parseBody(c, UpdateSettingsInput);
      if (config.role === "cortex" && (input.backupDir !== undefined || input.backupRemote !== undefined)) {
        throw new AppError("VALIDATION", "A board in the cloud backs up to the repository its deploy key is for");
      }
      const settings = services.settings.update(input);
      // Switching the price fetch back on fetches now if the list is a day old, not at the next hourly check.
      if (input.modelPriceFetch === true) void integrations.modelPrices.refresh().catch(() => undefined);
      return c.json(settings);
    }),
  );

  // A signed-in browser offers its time zone while the cloud server has none; the server decides whether to take it.
  app.post(
    "/api/settings/time-zone",
    handle(async (c) => c.json(services.settings.fillTimeZone((await parseBody(c, FillTimeZoneInput)).timeZone))),
  );

  // LiteLLM's model prices: where usage estimates' prices come from, and Refresh now (at most once a minute).
  app.get(
    "/api/model-prices",
    handle((c) => c.json(integrations.modelPrices.status())),
  );
  app.post(
    "/api/model-prices/refresh",
    handle(async (c) => c.json(await integrations.modelPrices.refresh({ force: true }))),
  );

  app.post(
    "/api/settings/ask",
    handle(async (c) => c.json(await integrations.askSettings(await parseBody(c, AskSettingsInput)))),
  );

  app.get(
    "/api/integrations/status",
    handle((c) => c.json({ t3: integrations.t3Status(), gitHosts: integrations.gitHostStatuses() })),
  );
  app.get(
    "/api/integrations/t3/status",
    handle((c) => c.json(integrations.t3Status())),
  );
  app.get(
    "/api/integrations/t3/projects",
    handle(async (c) => c.json(await integrations.listT3Projects())),
  );
  const importProjects = handle(async (c) => {
    const { t3ProjectIds } = await parseBody(c, z.object({ t3ProjectIds: z.array(z.string()).min(1) }));
    return c.json(await integrations.importT3Projects(t3ProjectIds));
  });
  app.post("/api/integrations/t3/import", importProjects);
  app.post("/api/integrations/t3/import-projects", importProjects);
  app.get(
    "/api/integrations/t3/models",
    handle(async (c) => c.json(await integrations.t3ModelCatalog())),
  );
  app.post(
    "/api/integrations/t3/test",
    handle(async (c) => c.json(await integrations.testT3())),
  );
  app.post(
    "/api/integrations/t3/connect",
    handle(async (c) => c.json(await integrations.connectT3((await parseBody(c, ConnectT3Input)).value))),
  );

  app.get(
    "/api/fs/browse",
    handle((c) => {
      const { path } = parseQuery(c, z.object({ path: z.string().optional() }));
      return c.json(browseDirectory(path));
    }),
  );
}
