import {
  CloneMachineProjectInput,
  MachineCheckoutInput,
  MachineFixId,
  type MachineFixesResponse,
  StartMachineFixInput,
  type MachineFolderSuggestions,
  type MachineProjectsView,
  type MachineProjectT3,
  ConnectMachineT3Input,
  type ConnectMachineT3Response,
  ReplaceMachineInput,
  RequestMachineUpdateInput,
  UpdateMachineInput,
  SetMachineTrustInput,
  SetPassesOnYesInput,
  MachineProvidersQuery,
  RescanMachineProvidersInput,
  SetMachineCliPathInput,
  PARTS_ON_CONNECT,
  ProviderId,
  type FleetResponse,
  type FsBrowseResult,
  type MachineBoardAccess,
  QuietProviderInput,
  type MachineProviders,
  type MachineProvidersResponse,
} from "@repo/contracts";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { AppContext } from "../../app.ts";
import { AppError } from "../../errors.ts";
import { ownerAtBrowser } from "../caller.ts";
import { forbidden } from "../guard.ts";
import { handle, idParam, noContent, parseBody, parseQuery } from "../respond.ts";

/**
 * The machines a board is connected to (docs/features/fleet.md#connecting-a-machine), for Settings. A
 * board's routes only: a runner connects to no machines. Machines join with a code (joinCodes); nothing here returns a
 * credential.
 */
export function registerFleetRoutes(app: Hono, ctx: AppContext): void {
  const { integrations, services } = ctx;
  const { fleet } = integrations;
  /** What the machine's credential allows is shown on every board of the server, an archived one too. */
  const tellBoards = () => {
    const boards = ctx.server?.boards.readable().map((board) => board.ctx) ?? [ctx];
    for (const { bus } of boards) bus.publish({ type: "fleet.changed" });
  };
  // How far the owner trusts the machine's agents (ADR 0046). Only the owner's browser writes under /api/fleet
  // (publicGuard's OWNERS_WRITES), and an agent can't make itself trusted from there.
  app.put(
    "/api/fleet/:id/trust",
    handle(async (c) => {
      const id = idParam(c);
      const { trust } = await parseBody(c, SetMachineTrustInput);
      const { before } = services.machineTrust.set(id, trust);
      // Whatever the level was: a sweep a board failed last time is done again now, as setting the same level again
      // is how the owner retries (M40). Each board is swept on its own, and an archived one when it is restored.
      if (ctx.server) ctx.server.boards.trustLowered();
      else services.approvals.recheckTrust();
      if (before !== trust) {
        console.info(`[fleet] ${services.fleet.get(id).name} is trusted ${trust} (was ${before})`);
        tellBoards();
      }
      return c.json(fleet.machine(id));
    }),
  );
  // Whether the machine's agents may pass on the owner's yes to a task (ADR 0056): the owner's alone, as the trust is.
  app.put(
    "/api/fleet/:id/pass-on-yes",
    handle(async (c) => {
      const id = idParam(c);
      const { passesOnYes } = await parseBody(c, SetPassesOnYesInput);
      const { before } = services.machineTrust.setPassesOnYes(id, passesOnYes);
      if (before !== passesOnYes) {
        const { name } = services.fleet.get(id);
        console.info(`[fleet] agents on ${name} may ${passesOnYes ? "now" : "no longer"} pass on the user's yes`);
        tellBoards();
        // So the machine lists the tool, or stops, now rather than at the next round. Cortex goes by its own either way.
        void integrations.remoteWork.syncSettings(id).catch(() => {});
      }
      return c.json(fleet.machine(id));
    }),
  );
  app.get(
    "/api/fleet",
    handle((c) => c.json(fleet.list() satisfies FleetResponse)),
  );
  // Each machine's agent CLIs, the models they list and their plan limits, as it last said or read again now
  // (docs/features/plan-limits.md). Reading is open; Rescan and a machine's CLI path are the owner's (OWNERS_WRITES).
  const { machineProviders } = integrations;
  app.get(
    "/api/fleet/providers",
    handle(async (c) => {
      // No refresh here: reading again past the caches starts each machine's CLIs, which only the owner's Rescan does.
      const { parts, machine } = parseQuery(c, MachineProvidersQuery);
      const read = await machineProviders.read({ parts, machineId: machine });
      return c.json(read satisfies MachineProvidersResponse);
    }),
  );
  app.post(
    "/api/fleet/providers/rescan",
    handle(async (c) => {
      const { machineId, parts } = await parseBody(c, RescanMachineProvidersInput);
      const read = await machineProviders.read({ parts: parts ?? PARTS_ON_CONNECT, refresh: true, machineId });
      return c.json(read satisfies MachineProvidersResponse);
    }),
  );
  const providerParam = (c: Context): ProviderId => {
    const provider = ProviderId.safeParse(c.req.param("provider")).data;
    if (!provider) throw new AppError("NOT_FOUND", "No such provider");
    return provider;
  };
  // The board's MCP server in each machine's agent CLIs (docs/features/mcp.md#board-access).
  app.get(
    "/api/fleet/board-access",
    handle((c) => c.json(integrations.boardAccess.list() satisfies MachineBoardAccess[])),
  );
  app.post(
    "/api/fleet/:id/providers/:provider/board",
    handle(async (c) => {
      const connected = await integrations.boardAccess.connect(idParam(c), providerParam(c));
      return c.json(connected satisfies MachineBoardAccess);
    }),
  );
  app.patch(
    "/api/fleet/:id/providers/:provider/board",
    handle(async (c) => {
      const { quiet } = await parseBody(c, QuietProviderInput);
      const view = integrations.boardAccess.setQuiet(idParam(c), providerParam(c), quiet);
      return c.json(view satisfies MachineBoardAccess);
    }),
  );
  app.put(
    "/api/fleet/:id/cli-path",
    handle(async (c) => {
      const { provider, path } = await parseBody(c, SetMachineCliPathInput);
      return c.json((await machineProviders.setCliPath(idParam(c), provider, path)) satisfies MachineProviders);
    }),
  );
  app.patch(
    "/api/fleet/:id",
    handle(async (c) => {
      const id = idParam(c);
      const input = await parseBody(c, UpdateMachineInput);
      const machine = fleet.update(id, input);
      // The machine keeps its own copy of Share session history, which goes with the settings: sent now rather than at
      // the next round. One that can't be reached gets it when it is.
      if (input.shareSessions !== undefined) void integrations.remoteWork.syncSettings(id).catch(() => {});
      return c.json(machine);
    }),
  );
  app.delete(
    "/api/fleet/:id",
    handle(async (c) => {
      await fleet.remove(idParam(c));
      return noContent(c);
    }),
  );
  // Each project's folder on the machine (docs/features/fleet.md#projects-on-a-machine, ADR 0019).
  const { machineProjects } = integrations;
  const projectParam = (c: Context) => c.req.param("projectId") ?? "";
  app.get(
    "/api/fleet/:id/projects",
    handle(async (c) => c.json((await machineProjects.view(idParam(c))) satisfies MachineProjectsView)),
  );
  app.get(
    "/api/fleet/:id/projects/:projectId/suggestions",
    handle(async (c) =>
      c.json({
        suggestions: await machineProjects.suggestions(idParam(c), projectParam(c)),
      } satisfies MachineFolderSuggestions),
    ),
  );
  app.post(
    "/api/fleet/:id/projects/:projectId/check",
    handle(async (c) => {
      const { path } = await parseBody(c, MachineCheckoutInput);
      return c.json(await machineProjects.check(idParam(c), projectParam(c), path));
    }),
  );
  app.put(
    "/api/fleet/:id/projects/:projectId",
    handle(async (c) => {
      const { path } = await parseBody(c, MachineCheckoutInput);
      return c.json(await machineProjects.set(idParam(c), projectParam(c), path));
    }),
  );
  // Starts the clone and answers at once; the Projects view follows it.
  app.post(
    "/api/fleet/:id/projects/:projectId/clone",
    handle(async (c) => {
      machineProjects.clone(idParam(c), projectParam(c), await parseBody(c, CloneMachineProjectInput));
      return c.body(null, 202);
    }),
  );
  app.delete(
    "/api/fleet/:id/projects/:projectId/clone",
    handle((c) => {
      machineProjects.dismissClone(idParam(c), projectParam(c));
      return noContent(c);
    }),
  );
  // The machine's folders, for the folder pickers: the owner's, at a browser, as what they hold is the user's.
  app.get(
    "/api/fleet/:id/fs/browse",
    handle(async (c) => {
      if (!ownerAtBrowser(c))
        return forbidden(c, "Only the owner can browse a machine's folders, signed in with a browser");
      const { path } = parseQuery(c, z.object({ path: z.string().max(4096).optional() }));
      return c.json((await machineProjects.browse(idParam(c), path)) satisfies FsBrowseResult);
    }),
  );
  // The project's checkout as a project in the machine's own T3 Code: whether it is, and adding it.
  app.get(
    "/api/fleet/:id/projects/:projectId/t3",
    handle(async (c) => c.json((await machineProjects.t3(idParam(c), projectParam(c))) satisfies MachineProjectT3)),
  );
  app.post(
    "/api/fleet/:id/projects/:projectId/t3",
    handle(async (c) =>
      c.json((await machineProjects.addToT3(idParam(c), projectParam(c))) satisfies MachineProjectT3),
    ),
  );
  // Fixing what the machine is missing (docs/features/fleet.md#fixing-from-the-board): starts and answers at
  // once; the card follows it in the list.
  const { machineFixes } = integrations;
  app.get(
    "/api/fleet/:id/fixes",
    handle((c) => c.json({ fixes: machineFixes.list(idParam(c)) } satisfies MachineFixesResponse)),
  );
  app.post(
    "/api/fleet/:id/fixes",
    handle(async (c) => {
      machineFixes.start(idParam(c), await parseBody(c, StartMachineFixInput));
      return c.body(null, 202);
    }),
  );
  app.delete(
    "/api/fleet/:id/fixes/:fix",
    handle((c) => {
      const fix = MachineFixId.safeParse(c.req.param("fix"));
      if (!fix.success) throw new AppError("VALIDATION", "That isn't a fix the board knows");
      machineFixes.dismiss(idParam(c), fix.data);
      return noContent(c);
    }),
  );
  // Tries every route now, whatever their waits.
  app.post(
    "/api/fleet/:id/check",
    handle(async (c) => c.json(await fleet.check(idParam(c)))),
  );
  // Checks again now what the machine is ready for (its ssh login and status), when the card or a menu opens.
  app.post(
    "/api/fleet/:id/readiness",
    handle(async (c) => c.json(await fleet.checkReadiness(idParam(c)))),
  );
  // Runs every project's checks on the machine now, for the card's Check now (they run every 10 minutes otherwise).
  app.post(
    "/api/fleet/:id/project-checks",
    handle((c) => {
      integrations.projectChecks.runOn(idParam(c));
      return noContent(c);
    }),
  );
  // Connects the machine's own T3 Code; the pairing link or token is passed on to it, never kept or returned here.
  app.post(
    "/api/fleet/:id/t3/connect",
    handle(async (c) => {
      const { value } = await parseBody(c, ConnectMachineT3Input);
      return c.json((await fleet.connectT3(idParam(c), value)) satisfies ConnectMachineT3Response);
    }),
  );
  // Another install takes this machine's place. The owner's, as every change to the Fleet is.
  app.post(
    "/api/fleet/:id/replace",
    handle(async (c) => {
      const { machineId, instanceId } = await parseBody(c, ReplaceMachineInput);
      return c.json(fleet.replace(idParam(c), { id: machineId, instanceId }, "user"));
    }),
  );
  app.post(
    "/api/fleet/:id/update",
    handle(async (c) =>
      c.json(await fleet.requestUpdate(idParam(c), (await parseBody(c, RequestMachineUpdateInput)).now)),
    ),
  );
}
