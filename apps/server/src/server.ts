import { existsSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { relative, sep } from "node:path";
import { serve } from "@hono/node-server";
import { WebSocketServer } from "ws";
import { serveStatic } from "@hono/node-server/serve-static";
import type { Context, Hono } from "hono";
import { BRAND, MAX_FLEET_FRAME_BYTES, type PairedBoard } from "@repo/contracts";
import { createApp, type AppContext } from "./app.ts";
import { createClosedApp, createFront } from "./boards/front.ts";
import { openBoards, type BoardFetch } from "./boards/host.ts";
import type { Boards } from "./boards/types.ts";
import type { Config } from "./config.ts";
import { sweepStaleAcpDirs } from "./integrations/acp/driver.ts";
import { isPidAlive } from "./integrations/agentSessions.ts";
import type { IntegrationOverrides } from "./integrations/index.ts";
import { createConnectionFile } from "./integrations/fleet/connectionFile.ts";
import { createOutward } from "./integrations/fleet/outward.ts";
import { boardsBeside, createHostedRunner, type HostedRunner } from "./hostedRunner.ts";
import { acceptsPeer } from "./http/addresses.ts";
import { instanceIdOf } from "./instance.ts";
import { createLocalRunner, type LocalRunner } from "./localRunner.ts";
import type { ServerMoveHooks, ServerMoves } from "./serverMoves/index.ts";
import { createServerMoveHosting, tailnetNameOfThisMachine } from "./serverMoves/hosting.ts";
import { removeServerFile, runningServer, writeServerFile } from "./serverFile.ts";
import { SETUP_COMMAND } from "./http/routes/passkey.ts";
import { publicOrigin } from "./signInConfig.ts";
import { createLoadMeter } from "./runner/load.ts";
import { freeSlotsOnMachine } from "./runner/share.ts";
import { createRunnerStores } from "./runner/stores.ts";

/**
 * Without a Cache-Control header Chromium guesses a freshness lifetime from Last-Modified and reuses its cached
 * index.html without asking, so after an update the window loads the old page and its old bundles. Vite's hashed
 * assets never change under the same name; everything else (index.html, favicons) is revalidated on each load.
 */
function staticCacheControl(root: string) {
  return (path: string, c: Context): void => {
    const [dir, ...rest] = relative(root, path).split(sep);
    const hashed = dir === "assets" && rest.length > 0;
    c.header("Cache-Control", hashed ? "public, max-age=31536000, immutable" : "no-cache");
  };
}

/** Why a runner may not connect to `board`: it serves one board, and never one it runs beside. */
function refusalOf(board: PairedBoard, paired: PairedBoard | null, own: readonly string[]): string | null {
  if (own.includes(board.instanceId)) return "This is the board's own machine: its tasks already run here.";
  if (!paired || paired.instanceId === board.instanceId) return null;
  return `This machine is paired with another board (${paired.name}). Unpair it first: ${BRAND.id}-server pair revoke --all`;
}

export interface RunningServer {
  /** The bound port (differs from `config.port` when that was 0). */
  port: number;
  url: string;
  /** Its app, for a call this process makes to it (a server move's, relayed by the runner it runs in). */
  fetch: BoardFetch;
  /** Stops pollers, closes the HTTP server (dropping open SSE streams) and the databases. */
  close(): Promise<void>;
  /**
   * Registers what to do when a runner has updated itself and must be started again: the caller closes the server
   * and exits so that its service restarts it (integrations/fleet/selfUpdate.ts).
   */
  onRestart(restart: () => void): void;
  /** A Cortex's: what its process does when a server move switches it to the copy, or ends it here (ADR 0043). */
  onServerMove(hooks: Partial<ServerMoveHooks>): void;
  homeDir: string;
  /** A runner's own context, or the default board's as it is now. */
  readonly ctx: AppContext;
  /** Every board that can be read; a runner's own context for a runner. */
  contexts: () => AppContext[];
  /** The server's boards; a runner has none. */
  boards: Boards | null;
  hostedRunner: HostedRunner | null;
  /** A Cortex's: this computer's runner, in its process (ADR 0041); null when it has none. */
  localRunner: LocalRunner | null;
}

/** The two servers of a machine's background service (service/supervisor.ts), each null while it doesn't run. */
export interface ServiceParts {
  runner: () => RunningServer | null;
  server: () => RunningServer | null;
  /** Set while the runner is switched on, whether or not it runs yet; `problem` says why it can't start. */
  runnerOn: () => { problem: string | null } | null;
  /** The config the service starts this computer's Cortex with: a server move to this machine starts it so first. */
  cortexConfig?: () => Config;
  /** Switches the service to running the Cortex, its runner inside it: a server move here just switched to the copy. */
  switchToCortex?: () => void;
}

/** A runner inside a Cortex (ADR 0041): that Cortex's app, which a Move back reaches through it (ADR 0043). */
export interface InsideCortex {
  cortex: () => BoardFetch | null;
}

/** What a server answers with and does by itself, whichever role it has. */
interface Served {
  fetch: BoardFetch;
  /** Once it listens, with its port known. */
  start(): void;
  /** Stops the work and closes the databases. */
  close(): void;
  /** Ends the connections machines opened that are the server's and not one board's (ADR 0038). */
  endConnections?(): void;
  contexts: () => AppContext[];
  ctx(): AppContext;
  boards: Boards | null;
  hostedRunner: HostedRunner | null;
  localRunner: LocalRunner | null;
  serverMoves?: ServerMoves | null;
}

/**
 * Starts the full server: API, SSE, MCP, pollers and the built web app. Shared by the CLI (main.ts) and
 * the desktop shell, which runs the bundled server in a child process.
 */
export async function startServer(
  config: Config,
  overrides?: IntegrationOverrides,
  service?: ServiceParts,
  inside?: InsideCortex,
): Promise<RunningServer> {
  // Copied because the Origin guard reads the port per request and port 0 is only known after listen.
  const runtime: Config = { ...config };
  const served =
    runtime.role === "runner"
      ? serveRunner(runtime, overrides, service, inside)
      : serveBoards(runtime, overrides, service);

  const listen = (hostname: string) =>
    new Promise<Server>((resolve, reject) => {
      // Compression off, as `ws` has it: it costs memory for every machine connected, and most messages are small.
      const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_FLEET_FRAME_BYTES });
      const s = serve(
        {
          fetch: served.fetch,
          port: runtime.port,
          hostname,
          // Machines connect to a board; nothing connects to a runner this way.
          ...(runtime.role === "runner" ? {} : { websocket: { server: sockets } }),
        },
        () => resolve(s as Server),
      );
      s.once("error", reject);
      // Dropped before a byte is read: a peer from the public internet gets no answer, not even a 403.
      if (runtime.bind === "private") {
        s.on("connection", (socket) => {
          if (!acceptsPeer(socket)) socket.destroy();
        });
      }
    });
  // `private` and `public` listen on every interface, IPv6 too (a tailnet name, or a host's private network, uses
  // both); `runtime.host` stays the address local clients are told (server.json). A machine with IPv6 switched off gets
  // IPv4 alone.
  const server = await (
    runtime.bind !== "loopback"
      ? listen("::").catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EAFNOSUPPORT" && error.code !== "EADDRNOTAVAIL") throw error;
          return listen("0.0.0.0");
        })
      : listen(runtime.host)
  ).catch((error: unknown) => {
    served.close();
    throw error;
  });

  const address = server.address();
  runtime.port = typeof address === "object" && address ? address.port : runtime.port;
  // Once for the computer, whatever runs on it. A hosted runner leaves both to the server it runs in, which installs the
  // same skills into the same folders, and shares its temp folder and its process id.
  const onUsersComputer = runtime.role !== "cortex" && !runtime.hostedBy;
  // After an update, installed copies of the board skill catch up with the app.
  if (onUsersComputer) served.ctx().services.skillSync.syncAll();
  // The folders ACP runs of a process that is gone left in the temp folder; before any run of this one starts.
  const acpTempDir = overrides?.acpTempDir === undefined ? tmpdir() : overrides.acpTempDir;
  if (acpTempDir && onUsersComputer) await sweepStaleAcpDirs(acpTempDir, isPidAlive);
  served.start();
  const url = `http://${runtime.host}:${runtime.port}`;
  writeServerFile(runtime.homeDir, url, runtime.signIn ? publicOrigin(runtime.signIn, runtime.port) : undefined);
  if (runtime.signIn?.provider.kind === "passkey" && served.ctx().services.passkeys.count() === 0) {
    console.warn(
      `[${BRAND.id}] nobody can sign in yet: there is no passkey. Run ${SETUP_COMMAND} and open the link it prints.`,
    );
  }
  for (const { outward } of served.contexts()) outward?.start();
  // Not awaited: the boards are up whether or not their runner starts, which says why it didn't in Settings.
  void served.hostedRunner?.start();
  // Likewise: Cortex is up whether or not this computer's runner is, and its log says why not.
  void served.localRunner?.start();

  let closing: Promise<void> | null = null;
  return {
    port: runtime.port,
    url,
    fetch: served.fetch,
    homeDir: runtime.homeDir,
    onRestart: (restart) => served.ctx().integrations.runnerHost.onRestart(restart),
    onServerMove: (hooks) => served.serverMoves?.setHooks(hooks),
    get ctx() {
      return served.ctx();
    },
    contexts: served.contexts,
    boards: served.boards,
    hostedRunner: served.hostedRunner,
    localRunner: served.localRunner,
    close() {
      const stop = () =>
        new Promise<void>((resolve) => {
          for (const { outward, integrations } of served.contexts()) {
            outward?.close();
            integrations.stop();
          }
          served.endConnections?.();
          removeServerFile(runtime.homeDir);
          server.close(() => {
            served.close();
            resolve();
          });
          // SSE streams never end on their own; without this close() waits for every open board tab.
          server.closeAllConnections();
        });
      // The runner it hosts first: it reads the boards' settings as it stops.
      const runners = () =>
        Promise.all([served.hostedRunner?.close(), served.localRunner?.close()]).then(() => undefined);
      closing ??= runners().then(stop, stop);
      return closing;
    },
  };
}

/** A runner: a store for each board of the server it works for (runner/stores.ts), the machine API and the connection. */
function serveRunner(
  runtime: Config,
  overrides?: IntegrationOverrides,
  service?: ServiceParts,
  inside?: InsideCortex,
): Served {
  const log = overrides?.log ?? console;
  const hosting = createServerMoveHosting({
    runnerHome: runtime.homeDir,
    cortexConfig: () => service?.cortexConfig?.() ?? null,
    // The same fakes as this runner, so a test's Cortex reaches nothing real.
    start: (config) => startServer(config, overrides),
    switchToCortex: () => service?.switchToCortex?.(),
    ...(inside ? { cortexHere: inside.cortex } : {}),
    tailnetName: overrides?.tailnetName ?? tailnetNameOfThisMachine,
    ...(overrides?.moveFetch ? { fetch: overrides.moveFetch } : {}),
    log,
    now: () => overrides?.now?.() ?? new Date(),
  });
  const stores = createRunnerStores({
    config: runtime,
    overrides,
    app: (store) => createApp(store).fetch,
    prepare: (ctx, all) => {
      const { fleetAuth } = ctx.services;
      ctx.serverMoveHosting = hosting;
      if (service) {
        ctx.integrations.runnerHost.besideBoard(() => {
          const contexts = service.server()?.contexts() ?? [];
          if (contexts.length === 0) return null;
          const boards = contexts.map((board) => board.integrations.asLocalBoard());
          return {
            instanceIds: contexts.map((board) => board.instanceId),
            workInFlight: () => boards.reduce((sum, board) => sum + board.workInFlight(), 0),
            agentMcp: () => boards[0]!.agentMcp(),
            boards: service.server()?.boards ?? null,
          };
        });
      }
      ctx.outward = createOutward({
        file: createConnectionFile(runtime.homeDir),
        // How busy it is and the tasks it can start, for a board's pick on Any machine (ADR 0039).
        load: createLoadMeter(() =>
          freeSlotsOnMachine(
            stores.contexts().map((store) => ({ boardId: store.runner?.boardId ?? null, services: store.services })),
            new Date(),
          ),
        ),
        serve: async (request, pairing) => all.fetch(request, undefined, pairing),
        refuse: (board) =>
          refusalOf(board, fleetAuth.pairings()[0]?.board ?? null, boardsBeside(runtime, ctx.integrations.runnerHost)),
        ...overrides?.runnerHost?.outward,
        ...(overrides?.log ? { log: overrides.log } : {}),
      });
    },
    ...(overrides?.log ? { log: overrides.log } : {}),
  });
  const ctx = stores.first;
  return {
    fetch: (request, env) => stores.fetch(request, env),
    start: () => stores.start(),
    close: () => {
      void hosting.close();
      stores.close();
    },
    contexts: () => stores.contexts(),
    ctx: () => ctx,
    boards: null,
    hostedRunner: null,
    localRunner: null,
  };
}

/** A board or a cloud server: every board on its list, each behind its own address (boards/front.ts). */
function serveBoards(runtime: Config, overrides?: IntegrationOverrides, service?: ServiceParts): Served {
  let hosted: HostedRunner | null = null;
  const web = runtime.webDist && existsSync(runtime.webDist) ? runtime.webDist : null;
  const withWeb = (app: Hono): BoardFetch => {
    if (web) {
      const onFound = staticCacheControl(web);
      app.use("/*", serveStatic({ root: web, onFound }));
      // SPA fallback for client-side routes.
      app.get("*", serveStatic({ root: web, path: "index.html", onFound }));
    }
    return (request, env) => app.fetch(request, env);
  };
  const runnerHere = runtime.role === "cortex" ? (runtime.localRunner ?? null) : null;
  const host = openBoards({
    config: runtime,
    overrides,
    app: (ctx) => withWeb(createApp(ctx)),
    closedApp: (boards, board) => withWeb(createClosedApp(boards, board)),
    hostedRunner: () => hosted ?? undefined,
    ownRunner: () => (runnerHere ? instanceIdOf(runnerHere.homeDir) : null),
  });
  const current = (): AppContext => {
    const [board] = host.readable();
    return (host.readable().find((b) => b.id === host.defaultId()) ?? board!).ctx;
  };
  // A board may also run tasks for another board, in a second server in this process; off unless the user lets it.
  if (runtime.role === "board") {
    hosted = createHostedRunner({
      board: runtime,
      boardInstanceIds: () => host.contexts().map((ctx) => ctx.instanceId),
      boards: () => host,
      boardServices: () => current().services,
      // A hosted runner gets the same fakes, so a test's board and its runner reach nothing real.
      start: (runner) => startServer(runner, overrides),
      changed: () => {
        for (const ctx of host.contexts()) ctx.bus.publish({ type: "runner.changed" });
      },
      ...(service ? { serviceRunner: service.runner, serviceRunnerOn: service.runnerOn } : {}),
      otherRunner: async () => {
        const found = runtime.otherRunnerHome ? await runningServer(runtime.otherRunnerHome) : null;
        return found?.health.role === "runner" ? found.url : null;
      },
    });
    // The boards were opened before it was there to show.
    host.withHostedRunner();
  }
  const front = createFront(host, withWeb);
  // A Cortex on this computer runs this computer's tasks in a runner of its own, joined to it like any other (ADR 0041).
  const localRunner = runnerHere
    ? createLocalRunner({
        cortex: runtime,
        runner: runnerHere,
        boardInstanceIds: () => host.contexts().map((ctx) => ctx.instanceId),
        verifiesHere: (instanceId, token) =>
          host
            .contexts()
            .find((ctx) => ctx.instanceId === instanceId)
            ?.services.devices.verify(token)?.kind === "runner",
        joinCodes: () => current().services.joinCodes,
        serverMoveWaiting: () => host.serverMoves?.receiver.waiting() ?? false,
        start: (config) => startServer(config, overrides, undefined, { cortex: () => front }),
        otherRunner: async () => {
          const found = await runningServer(runnerHere.homeDir);
          return found?.health.role === "runner" ? found.url : null;
        },
      })
    : null;
  return {
    fetch: front,
    start: host.start,
    close: host.close,
    endConnections: () => host.scope(host.defaultId()).machines.connections.close(),
    contexts: host.contexts,
    ctx: current,
    boards: host,
    hostedRunner: hosted,
    localRunner,
    serverMoves: host.serverMoves,
  };
}
