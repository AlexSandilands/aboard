import {
  CloneMachineProjectInput,
  ConnectMachineInput,
  MachineCheckoutInput,
  MachineFixId,
  type MachineFixesResponse,
  StartMachineFixInput,
  type MachineFolderSuggestions,
  type MachineProjectsView,
  type MachineProjectT3,
  ConnectMachineT3Input,
  type ConnectMachineT3Response,
  HOSTED_RUNNER_JOIN_PATH,
  HOSTED_RUNNER_PAIRING_PATH,
  JoinHostedRunnerInput,
  HOSTED_RUNNER_PATH,
  UpdateHostedRunnerInput,
  type HostedRunnerPairingCode,
  type HostedRunnerStatus,
  RepairMachineInput,
  ReplaceMachineInput,
  RequestMachineUpdateInput,
  UpdateMachineInput,
  MachineBoardInput,
  LocalBoardChange,
  type ConnectMachineResult,
  type FleetResponse,
} from "@repo/contracts";
import type { Context, Hono } from "hono";
import type { AppContext } from "../../app.ts";
import { AppError } from "../../errors.ts";
import type { HostedRunner } from "../../hostedRunner.ts";
import { handle, idParam, noContent, parseBody } from "../respond.ts";
import { boardsOwnerOnly } from "./boards.ts";

/**
 * The machines a board is connected to (docs/features/fleet.md#connecting-a-machine), for Settings. A
 * board's routes only: a runner connects to no machines. Nothing here returns a pairing code or a token.
 */
export function registerFleetRoutes(app: Hono, { config, integrations, hostedRunner }: AppContext): void {
  if (hostedRunner) registerHostedRunnerRoutes(app, hostedRunner);
  const { fleet } = integrations;
  app.get(
    "/api/fleet",
    handle((c) => c.json(fleet.list() satisfies FleetResponse)),
  );
  // `via: "code"` answers with the machine; `via: "ssh"` with an install, which then shows in the list until dismissed.
  app.post(
    "/api/fleet",
    handle(async (c) =>
      c.json((await fleet.connect(await parseBody(c, ConnectMachineInput))) satisfies ConnectMachineResult, 201),
    ),
  );
  app.delete(
    "/api/fleet/installs/:id",
    handle((c) => {
      fleet.dismissInstall(idParam(c));
      return noContent(c);
    }),
  );
  app.patch(
    "/api/fleet/:id",
    handle(async (c) => c.json(fleet.update(idParam(c), await parseBody(c, UpdateMachineInput)))),
  );
  // Which boards of the server the machine works for (ADR 0037).
  app.put(
    "/api/fleet/:id/boards/:boardId",
    handle(async (c) =>
      c.json(fleet.setForBoard(idParam(c), c.req.param("boardId") ?? "", await parseBody(c, MachineBoardInput))),
    ),
  );
  // The boards on the machine's own computer (ADR 0037): only the owner changes them, never a program's credential.
  app.post(
    "/api/fleet/:id/local-boards",
    boardsOwnerOnly(config),
    handle(async (c) => c.json(await fleet.manageBoards(idParam(c), await parseBody(c, LocalBoardChange)))),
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
  app.post(
    "/api/fleet/:id/pair",
    handle(async (c) => c.json(await fleet.repair(idParam(c), (await parseBody(c, RepairMachineInput)).code))),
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

/**
 * This board's own runner, for another board (docs/features/fleet.md#a-board-that-is-also-a-runner).
 * Making a pairing code here is what `<id>-server pair` is on a runner: a local request, which ADR 0003 already
 * trusts as the user, and the code goes only to this machine's Settings.
 */
function registerHostedRunnerRoutes(app: Hono, hosted: HostedRunner): void {
  app.get(
    HOSTED_RUNNER_PATH,
    handle((c) => c.json(hosted.status() satisfies HostedRunnerStatus)),
  );
  app.patch(
    HOSTED_RUNNER_PATH,
    handle(async (c) =>
      c.json((await hosted.configure(await parseBody(c, UpdateHostedRunnerInput))) satisfies HostedRunnerStatus),
    ),
  );
  app.post(
    HOSTED_RUNNER_PAIRING_PATH,
    handle((c) => {
      c.header("cache-control", "no-store");
      return c.json(hosted.pairingCode() satisfies HostedRunnerPairingCode);
    }),
  );
  // Use this computer, from the desktop app showing a board elsewhere: the app asks the user first, in a dialog of its own.
  app.post(
    HOSTED_RUNNER_JOIN_PATH,
    handle(async (c) => {
      c.header("cache-control", "no-store");
      return c.json((await hosted.join(await parseBody(c, JoinHostedRunnerInput))) satisfies HostedRunnerStatus);
    }),
  );
  // Unpairs the board it works for; the tasks it holds stay in its data dir until that board, paired again, takes them.
  app.delete(
    HOSTED_RUNNER_PAIRING_PATH,
    handle((c) => c.json(hosted.unpair() satisfies HostedRunnerStatus)),
  );
}
