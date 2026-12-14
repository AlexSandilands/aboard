import { BRAND, type Health } from "@repo/contracts";
import { Hono } from "hono";
import type { Config } from "./config.ts";
import type { EventBus } from "./bus.ts";
import type { Services } from "./services/types.ts";
import type { Integrations } from "./integrations/types.ts";
import { registerSse } from "./sse.ts";
import { registerApiRoutes } from "./http/routes.ts";
import { createMachineToolCaller, registerMcp } from "./mcp/server.ts";
import { registerRunMcp } from "./mcp/runTools.ts";
import { createRunCaller } from "./mcp/sentRunTools.ts";
import { guard } from "./http/guard.ts";
import { deviceOf } from "./http/caller.ts";
import { asRequester, requesterOf } from "./services/requester.ts";
import { internalRequester, publicGuard } from "./http/publicGuard.ts";
import { registerAuthRoutes } from "./http/routes/auth.ts";
import { registerDeviceRoutes } from "./http/routes/devices.ts";
import { createSignInProvider } from "./integrations/signIn/index.ts";
import type { SignInProvider } from "./integrations/signIn/types.ts";
import { registerFleetConnectRoute } from "./http/routes/fleetConnect.ts";
import { registerFleetJoinRoutes } from "./http/routes/fleetJoin.ts";
import { registerFleetApiRoutes } from "./http/routes/fleetApi.ts";
import { registerHostedRunnerForwarding } from "./http/hostedForward.ts";
import type { HostedRunner } from "./hostedRunner.ts";
import type { Outward } from "./integrations/fleet/outward.ts";
import { requestLabel, track } from "./integrations/loopMonitor.ts";

export interface AppContext {
  config: Pick<Config, "port" | "webPort" | "token" | "userHome"> &
    Partial<Pick<Config, "webDist" | "demo" | "role" | "bind" | "hostedBy" | "signIn" | "proxy">>;
  /** This server's identity (instance.ts), which the machine descriptor reports. */
  instanceId: string;
  bus: EventBus;
  services: Services;
  integrations: Integrations;
  /** A board's: the runner it hosts for another board when the user lets other machines run tasks here. */
  hostedRunner?: HostedRunner;
  /** A runner's: the connection it opens to its board, when its user gave it one to connect to. */
  outward?: Outward;
  /** A cloud server's sign-in service, when a test brings its own; made from the config unless set. */
  signInProvider?: SignInProvider;
}

/** Composes the HTTP app. Exported separately from main.ts so tests can drive it via app.request(). */
export function createApp(ctx: AppContext): Hono {
  const app = new Hono();
  const { signIn } = ctx.config;
  if (ctx.config.role === "cortex") {
    // It is made to be reached from anywhere, so it never runs on the localhost guard.
    if (!signIn) throw new Error("A cloud server needs sign-in");
    app.use("*", publicGuard({ config: ctx.config, signIn, devices: ctx.services.devices }));
    // What a request changes is put down to its credential, whatever name it gives itself (cortex.md#approval).
    app.use("*", (c, next) => asRequester(internalRequester(c.req.raw) ?? requesterOf(deviceOf(c)), next));
  } else {
    app.use(
      "*",
      guard({
        config: ctx.config,
        verifyFleetToken: (token) => ctx.services.fleetAuth.verify(token),
        verifyDevice: (token) => ctx.services.devices.verify(token),
      }),
    );
  }
  // Names the request in an event-loop stall line (integrations/loopMonitor.ts).
  app.use("*", (c, next) => {
    const label = requestLabel(c.req.method, c.req.path);
    return label ? track(label, next) : next();
  });
  app.get("/api/health", (c) =>
    c.json({ ok: true, id: BRAND.id, version: BRAND.version, role: ctx.config.role ?? "board" } satisfies Health),
  );
  // Before the routes: a task the hosted runner holds is the runner's to answer for.
  if (ctx.hostedRunner) registerHostedRunnerForwarding(app, ctx.hostedRunner);
  if (signIn) {
    registerAuthRoutes(app, ctx, { signIn, provider: ctx.signInProvider ?? createSignInProvider(signIn) });
  }
  if (ctx.config.role !== "runner") {
    registerDeviceRoutes(app, ctx);
    registerFleetConnectRoute(app, ctx);
    registerFleetJoinRoutes(app, ctx);
  }
  // A stream outlives the check at its start, so it asks again before it sends.
  registerSse(app, ctx.bus, (c) => {
    const device = deviceOf(c);
    return device === null || ctx.services.devices.active(device.id);
  });
  registerFleetApiRoutes(app, ctx);
  registerApiRoutes(app, ctx);
  registerMcp(app, ctx);
  registerRunMcp(app, ctx);
  // A machine holding tasks for this board reads the others through it.
  if (ctx.config.role !== "runner") ctx.integrations.fleetSync.setToolCaller(createMachineToolCaller(app, ctx));
  // So does a run this server sent to one, for the tools it has here.
  if (ctx.config.role === "cortex") ctx.integrations.fleetSync.setRunCaller(createRunCaller(app, ctx));
  return app;
}
