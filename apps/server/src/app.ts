import { BRAND, splitBoardPath, type Health } from "@repo/contracts";
import { Hono } from "hono";
import { getPath } from "hono/utils/url";
import type { BoardScope } from "./boards/types.ts";
import type { Config } from "./config.ts";
import type { EventBus } from "./bus.ts";
import { createFailureLimit, type FailureLimit } from "./services/failureLimit.ts";
import type { DevicesService } from "./services/devices.ts";
import type { MachinePairing } from "./services/fleetAuth.ts";
import type { Services } from "./services/types.ts";
import type { Integrations } from "./integrations/types.ts";
import { registerSse } from "./sse.ts";
import { registerApiRoutes } from "./http/routes.ts";
import { createMachineToolCaller, registerMcp } from "./mcp/server.ts";
import { registerRunMcp } from "./mcp/runTools.ts";
import { createRunCaller } from "./mcp/sentRunTools.ts";
import { guard } from "./http/guard.ts";
import { deviceOf, isLocalOwner } from "./http/caller.ts";
import { asRequester, requesterOf } from "./services/requester.ts";
import { internalRequester, publicGuard } from "./http/publicGuard.ts";
import { createSignInFlow, registerAuthRoutes } from "./http/routes/auth.ts";
import { registerPasskeyRoutes } from "./http/routes/passkey.ts";
import type { PasskeysService } from "./services/passkeys.ts";
import { registerConnectRoutes } from "./http/routes/connect.ts";
import { createClientMetadataReader, type ClientMetadataReader } from "./integrations/clientMetadata.ts";
import { createAppSignInCodes, type AppSignInCodes } from "./services/appSignIn.ts";
import type { ConnectorAccess } from "./services/connectorAccess.ts";
import { registerBoardRoutes, registerBoardRules } from "./http/routes/boards.ts";
import { registerMoveRoutes } from "./http/routes/moves.ts";
import { registerOldBoardRoutes } from "./http/routes/oldBoards.ts";
import { registerServerMoveRoutes } from "./http/routes/serverMoves.ts";
import { registerProjectMoveRoutes } from "./http/routes/projectMoves.ts";
import { machinesOf, registerDeviceRoutes } from "./http/routes/devices.ts";
import { createSignInProvider } from "./integrations/signIn/index.ts";
import type { SignInProvider } from "./integrations/signIn/types.ts";
import { registerFleetConnectRoute } from "./http/routes/fleetConnect.ts";
import { registerFleetJoinRoutes } from "./http/routes/fleetJoin.ts";
import { registerFleetApiRoutes } from "./http/routes/fleetApi.ts";
import { registerServerMoveHostingRoutes } from "./http/routes/serverMoveHosting.ts";
import { registerHostedRunnerForwarding } from "./http/hostedForward.ts";
import type { HostedRunner } from "./hostedRunner.ts";
import type { Outward } from "./integrations/fleet/outward.ts";
import type { ServerMoveHosting } from "./serverMoves/hosting.ts";
import type { RunnerScope } from "./runner/types.ts";
import { requestLabel, track } from "./integrations/loopMonitor.ts";

export interface AppContext {
  config: Pick<Config, "port" | "webPort" | "token" | "userHome"> &
    Partial<
      Pick<
        Config,
        | "webDist"
        | "demo"
        | "role"
        | "bind"
        | "hostedBy"
        | "insideCortex"
        | "signIn"
        | "proxy"
        | "basePath"
        | "pagePath"
        | "boardRef"
        | "besideBoards"
      >
    >;
  /** This server's identity (instance.ts), which the machine descriptor reports. */
  instanceId: string;
  bus: EventBus;
  services: Services;
  integrations: Integrations;
  /** A board's: the runner it hosts for another board when the user lets other machines run tasks here. */
  hostedRunner?: HostedRunner;
  /** A board's: the server it shares with others. None for a runner, or a test of one board. */
  server?: BoardScope;
  /** A runner's: the connection it opens to its board, when its user gave it one to connect to. */
  outward?: Outward;
  /** A runner's: what it does when the server it works for moves, to this machine or elsewhere (ADR 0043). */
  serverMoveHosting?: ServerMoveHosting;
  /** A runner's store: what it knows of the runner's other stores, one for each board of the server (ADR 0038). */
  runner?: RunnerScope;
  /** A cloud server's sign-in service, when a test brings its own; made from the config unless set. */
  signInProvider?: SignInProvider;
  /** Reads an app's metadata document, when a test brings its own. */
  readClientMetadata?: ClientMetadataReader;
}

/** What lets a request in, and what signs an owner in: the same for every board of a server. */
export interface GuardedBy {
  config: AppContext["config"];
  devices: DevicesService;
  /** A runner's: whose a paired board's token is. */
  verifyFleetToken: (token: string) => MachinePairing | null;
  signInProvider?: SignInProvider;
  /** The server's count of them, which its boards share; one of its own unless set. */
  failedSignIns?: FailureLimit;
  /** The codes the owner's yes makes for the desktop app, which every board of the server takes. */
  appSignIns?: AppSignInCodes;
  /** What apps connected by signing in hold (ADR 0035). */
  connectorAccess: ConnectorAccess;
  /** Reads an app's metadata document; the process's own unless a test brings one. */
  readClientMetadata?: ClientMetadataReader;
  /** A board's name by its id, for the page that asks the owner to allow an app; none on a server of one board. */
  boardName?: (id: string) => string | null;
  /** The owner's passkeys, the server's: what `passkey` sign-in checks. */
  passkeys: PasskeysService;
  /** Why devices and passkeys aren't changed now: the server moves away, or moved (`ServerMoves.devicesRefusal`). */
  devicesRefusal?: () => string | null;
}

/** One for the process: what it keeps is about apps, not boards. */
let processMetadataReader: ClientMetadataReader | null = null;

/**
 * An app behind the guard of its role, with nothing in it yet. The board in front of a path is taken off before any route
 * or rule looks at it, so `/b/<id>/api/tasks` is `/api/tasks` to all of them: the server picked this app by it.
 */
export function guardedApp({ config, devices, verifyFleetToken, connectorAccess }: GuardedBy): Hono {
  const app = new Hono({ getPath: (request) => splitBoardPath(getPath(request)).path });
  const { signIn } = config;
  if (config.role === "cortex") {
    // It is made to be reached from anywhere, so it never runs on the localhost guard.
    if (!signIn) throw new Error("A cloud server needs sign-in");
    app.use("*", publicGuard({ config, signIn, devices, connections: connectorAccess }));
    // What a request changes is put down to its credential, whatever name it gives itself (cortex.md#approval).
    app.use("*", (c, next) => asRequester(internalRequester(c.req.raw) ?? requesterOf(deviceOf(c)), next));
  } else {
    app.use("*", guard({ config, verifyFleetToken, verifyDevice: (token) => devices.verify(token) }));
  }
  // Names the request in an event-loop stall line (integrations/loopMonitor.ts).
  app.use("*", (c, next) => {
    const label = requestLabel(c.req.method, c.req.path);
    return label ? track(label, next) : next();
  });
  app.get("/api/health", (c) =>
    c.json({ ok: true, id: BRAND.id, version: BRAND.version, role: config.role ?? "board" } satisfies Health),
  );
  return app;
}

/** The sign-in pages, on a cloud server. */
export function registerSignIn(
  app: Hono,
  {
    config,
    devices,
    signInProvider,
    failedSignIns,
    appSignIns,
    connectorAccess,
    readClientMetadata,
    boardName,
    passkeys,
    devicesRefusal,
  }: GuardedBy,
): void {
  const { signIn } = config;
  if (!signIn) return;
  const provider = signInProvider ?? createSignInProvider(signIn);
  const failures = failedSignIns ?? createFailureLimit(() => new Date());
  const flow = createSignInFlow({ signIn, provider, config, devices });
  registerAuthRoutes(
    app,
    { config },
    { signIn, provider, flow, failures, devices, appCodes: appSignIns ?? createAppSignInCodes() },
  );
  if (provider.kind === "ceremony") {
    registerPasskeyRoutes(app, { signIn, flow, failures, passkeys, refusal: devicesRefusal });
  }
  // An app the owner talks to connects by signing in (ADR 0035): only a server that has sign-in, which is a cloud one.
  if (config.role === "cortex") {
    registerConnectRoutes(app, {
      port: config.port,
      signIn,
      access: connectorAccess,
      startSignIn: flow.start,
      failures,
      readMetadata: readClientMetadata ?? (processMetadataReader ??= createClientMetadataReader()),
      boardName: boardName ?? (() => null),
    });
  }
}

/** Composes the HTTP app of one board. Exported separately from main.ts so tests can drive it via app.request(). */
export function createApp(ctx: AppContext): Hono {
  const { devices, fleetAuth } = ctx.services;
  const by: GuardedBy = {
    config: ctx.config,
    devices,
    verifyFleetToken: (token) => fleetAuth.verify(token),
    connectorAccess: ctx.services.connectorAccess,
    passkeys: ctx.services.passkeys,
    ...(ctx.readClientMetadata ? { readClientMetadata: ctx.readClientMetadata } : {}),
    ...(ctx.signInProvider ? { signInProvider: ctx.signInProvider } : {}),
    ...(ctx.server
      ? {
          failedSignIns: ctx.server.failedSignIns,
          appSignIns: ctx.server.appSignIns,
          boardName: (id: string) => ctx.server!.boards.list().find((board) => board.id === id)?.name ?? null,
          devicesRefusal: () => ctx.server!.serverMoves()?.devicesRefusal() ?? null,
        }
      : {}),
  };
  const app = guardedApp(by);
  registerSignIn(app, by);
  if (ctx.server) registerBoardRules(app, ctx.server);
  // Before the routes: a task the hosted runner holds is the runner's to answer for.
  if (ctx.hostedRunner) registerHostedRunnerForwarding(app, ctx.hostedRunner, ctx.services);
  if (ctx.config.role !== "runner") {
    if (ctx.server) registerBoardRoutes(app, { config: ctx.config, server: ctx.server });
    if (ctx.server) registerProjectMoveRoutes(app, { config: ctx.config, server: ctx.server });
    registerMoveRoutes(app, ctx);
    registerOldBoardRoutes(app, ctx);
    registerServerMoveRoutes(app, ctx);
    registerDeviceRoutes(app, {
      config: ctx.config,
      devices,
      machines: () => ctx.server?.boards.machines() ?? machinesOf(ctx.integrations),
      credentialRevoked: (id) => (ctx.server?.boards ?? ctx.integrations.fleet).credentialRevoked(id),
      redirectOf: (id) => ctx.services.connectorAccess.redirectOf(id),
      passkeys: ctx.services.passkeys,
      refusal: () => ctx.server?.serverMoves()?.devicesRefusal() ?? null,
    });
    registerFleetConnectRoute(app, ctx);
    registerFleetJoinRoutes(app, ctx);
  }
  // A stream outlives the check at its start, so it asks again before it sends.
  registerSse(app, ctx.bus, (c) => {
    const device = deviceOf(c);
    return device === null || isLocalOwner(device) || ctx.services.devices.active(device.id);
  });
  registerFleetApiRoutes(app, ctx);
  registerServerMoveHostingRoutes(app, ctx);
  registerApiRoutes(app, ctx);
  registerMcp(app, ctx);
  registerRunMcp(app, ctx);
  // A machine holding tasks for this board reads the others through it.
  if (ctx.config.role !== "runner") ctx.integrations.fleetSync.setToolCaller(createMachineToolCaller(app, ctx));
  // So does a run this server sent to one, for the tools it has here.
  if (ctx.config.role === "cortex") ctx.integrations.fleetSync.setRunCaller(createRunCaller(app, ctx));
  return app;
}
