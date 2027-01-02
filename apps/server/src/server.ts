import { existsSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { serve } from "@hono/node-server";
import { messageOf } from "./integrations/util.ts";
import { listenForServe } from "./integrations/signIn/serveSocket.ts";
import { WebSocketServer } from "ws";
import type { Hono } from "hono";
import { BRAND, MAX_FLEET_FRAME_BYTES } from "@repo/contracts";
import { createApp, type AppContext } from "./app.ts";
import { createClosedApp, createFront } from "./boards/front.ts";
import { openBoards, type BoardFetch } from "./boards/host.ts";
import type { Boards } from "./boards/types.ts";
import type { Config } from "./config.ts";
import { dataIsNewer, takeDataFolder } from "./dataFolder.ts";
import { sweepStaleAcpDirs } from "./integrations/acp/driver.ts";
import { isPidAlive } from "./integrations/agents/agentSessions.ts";
import type { IntegrationOverrides } from "./integrations/deps.ts";
import { connectionCredentialId, createConnectionFile } from "./fleet/runner/connectionFile.ts";
import { createOutward } from "./fleet/runner/outward.ts";
import { acceptsPeer } from "./http/peers.ts";
import { createReadQueue, type ReadQueue } from "./http/readQueue.ts";
import { serveWebApp } from "./http/webApp.ts";
import { instanceIdOf } from "./instance.ts";
import { createLocalRunner, type LocalRunner } from "./localRunner.ts";
import type { ServerMoveHooks, ServerMoves } from "./serverMoves/index.ts";
import { createServerMoveHosting, tailnetNameOfThisMachine } from "./serverMoves/hosting.ts";
import { removeServerFile, runningServer, writeServerFile } from "./serverFile.ts";
import { SETUP_COMMAND } from "./http/routes/passkey.ts";
import { publicOrigin } from "./signInConfig.ts";
import { createLoadMeter } from "./fleet/runner/load.ts";
import { freeSlotsOnMachine } from "./fleet/runner/share.ts";
import { createRunnerStores } from "./fleet/runner/stores.ts";
import { noteTakenUp } from "./updates/copy.ts";
import type { OwnUpdate } from "./updates/steps.ts";

/** For a port that comes free in a moment (`portComesFree`): how long that may take, and how often it is tried. */
const PORT_WITHIN_MS = 30_000;
const PORT_AGAIN_MS = 50;

export interface RunningServer {
  /** The bound port (differs from `config.port` when that was 0). */
  port: number;
  url: string;
  /** Its app, for a call this process makes to it (a server move's, relayed by the runner it runs in). */
  fetch: BoardFetch;
  /** Stops pollers and a runner's operations, closes the HTTP server (dropping open SSE streams) and the databases. */
  close(): Promise<void>;
  /**
   * Registers what to do when a runner has updated itself and must be started again: the caller closes the server
   * and exits so that its service restarts it (fleet/runner/selfUpdate.ts).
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
  /** A Cortex's: this computer's runner, in its process (ADR 0041); null when it has none. */
  localRunner: LocalRunner | null;
}

/**
 * A machine's background service (osService/supervisor.ts) as its servers see it; its runner is null while off. The image
 * gives its Cortex the parts of it that an update takes (run.ts).
 */
export interface ServiceParts {
  runner: () => RunningServer | null;
  /** The config the service starts this computer's Cortex with: a server move to this machine starts it so first. */
  cortexConfig?: () => Config;
  /** Switches the service to running the Cortex, its runner inside it: a server move here just switched to the copy. */
  switchToCortex?: () => void;
  /** How its Cortex updates itself (ADR 0057); null where the service can't put a release in place. */
  update?: CortexUpdateHere | null;
  /** Asked once a Cortex has opened its boards and before any of them does anything; throwing keeps it from starting. */
  opened?: (boards: Boards) => void;
  /** Whether the Cortex it starts now is a new version's on trial, whose data an update that goes back replaces. */
  onTrial?: () => boolean;
  /**
   * Asked right before a Cortex listens: whether something that answers on its port until then, which this tells, lets go
   * of it in a moment. The image's entry point does for a new version on trial (ADR 0060).
   */
  portComesFree?: () => boolean;
  /**
   * Waited for once all of a Cortex has started and before it takes any call; one that fails keeps it from starting. What
   * a new version on trial was told would be lost with the way back (ADR 0057).
   */
  started?: () => void | Promise<void>;
}

/** What a Cortex needs of the service or the image it runs in to update itself. */
export interface CortexUpdateHere extends Pick<OwnUpdate, "install" | "shortOfRoom" | "outcome" | "told" | "keep"> {
  /**
   * Stops this Cortex, copies the data and starts `version`. Rejects when it can't even begin, with Cortex still running;
   * what goes wrong later is the outcome's to say, at Cortex's next start.
   */
  apply(version: string): Promise<void>;
}

/** A runner inside a Cortex (ADR 0041). */
export interface InsideCortex {
  /** That Cortex's app, which a Move back reaches through it (ADR 0043). */
  cortex: () => BoardFetch | null;
  /** Lets go of the runner's data folder, which that Cortex has taken for it. */
  letGo: () => void;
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
  localRunner: LocalRunner | null;
  serverMoves?: ServerMoves | null;
  /** A Cortex's: told of everything that comes in. */
  reads?: ReadQueue;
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
  const letGo = inside?.letGo ?? takeDataFolder(runtime.homeDir);
  let served: Served;
  try {
    if (!service?.onTrial?.()) noteTakenUp(runtime.homeDir);
    const opened =
      runtime.role === "runner"
        ? serveRunner(runtime, overrides, service, inside)
        : serveBoards(runtime, overrides, service);
    served = {
      ...opened,
      close: () => {
        try {
          opened.close();
        } finally {
          letGo();
        }
      },
    };
  } catch (error) {
    letGo();
    throw error;
  }
  if (served.boards && service?.opened) {
    try {
      service.opened(served.boards);
    } catch (error) {
      served.close();
      throw error;
    }
  }

  const startsLast = served.boards ? service?.started : undefined;
  let ready = !startsLast;
  /** Machines' connections come in through it too. */
  const answer: typeof served.fetch = (request, env, pairing) => {
    served.reads?.arrived();
    return ready
      ? served.fetch(request, env, pairing)
      : Response.json(
          { error: { code: "UNAVAILABLE", message: `${BRAND.name} is starting. Try again in a moment.` } },
          { status: 503, headers: { "retry-after": "1" } },
        );
  };
  const countConnections = (listener: Server) => void listener.on("connection", () => served.reads?.arrived());

  const listen = (hostname: string) =>
    new Promise<Server>((resolve, reject) => {
      // Compression off, as `ws` has it: it costs memory for every machine connected, and most messages are small.
      const sockets = new WebSocketServer({
        noServer: true,
        maxPayload: MAX_FLEET_FRAME_BYTES,
      });
      const s = serve(
        {
          fetch: answer,
          port: runtime.port,
          hostname,
          // Machines connect to a board; nothing connects to a runner this way.
          ...(runtime.role === "runner" ? {} : { websocket: { server: sockets } }),
        },
        () => resolve(s as Server),
      );
      s.once("error", reject);
      countConnections(s as Server);
      // Dropped before a byte is read: a peer from the public internet gets no answer, not even a 403.
      if (runtime.bind === "private") {
        s.on("connection", (socket) => {
          if (!acceptsPeer(socket)) socket.destroy();
        });
      }
    });
  /** How long the port may take to come free; 0 when nothing of ours has it. */
  let waitMs = 0;
  const take = async (hostname: string): Promise<Server> => {
    const until = Date.now() + waitMs;
    for (;;) {
      try {
        return await listen(hostname);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || Date.now() >= until) throw error;
        await new Promise((resolve) => setTimeout(resolve, PORT_AGAIN_MS));
      }
    }
  };
  // `private` and `public` listen on every interface, IPv6 too (a tailnet name, or a host's private network, uses
  // both); `runtime.host` stays the address local clients are told (server.json). A machine with IPv6 switched off gets
  // IPv4 alone.
  let server: Server;
  try {
    if (served.boards && service?.portComesFree?.()) waitMs = PORT_WITHIN_MS;
    server = await (runtime.bind !== "loopback"
      ? take("::").catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EAFNOSUPPORT" && error.code !== "EADDRNOTAVAIL") throw error;
          return take("0.0.0.0");
        })
      : take(runtime.host));
  } catch (error) {
    served.close();
    throw error;
  }

  let forServe: Server | null = null;
  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    const stop = () =>
      new Promise<void>((resolve) => {
        // Taken now: what they started is waited for below, before the databases they read are closed.
        const operations: Promise<void>[] = [];
        for (const { outward, integrations } of served.contexts()) {
          outward?.close();
          integrations.stop();
          operations.push(integrations.runnerHost.jobs.close());
        }
        served.endConnections?.();
        removeServerFile(runtime.homeDir);
        // Both listeners closed before the databases are: serve's removes its socket file as it closes.
        const closed = (listener: Server) =>
          new Promise<void>((done) => {
            listener.close(() => done());
            // SSE streams never end on their own; without this close() waits for every open board tab.
            listener.closeAllConnections();
          });
        void (async () => {
          await Promise.all([closed(server), ...(forServe ? [closed(forServe)] : []), ...operations]);
          served.close();
          resolve();
        })();
      });
    // Its runner first: it reads the boards' settings as it stops.
    const runners = async () => {
      await served.localRunner?.close();
    };
    closing ??= runners().then(stop, stop);
    return closing;
  };

  let url: string;
  try {
    // With Tailscale sign-in, where `tailscale serve` reaches it: the login it names is believed there alone.
    if (runtime.signIn?.provider.kind === "tailscale") {
      forServe = await listenForServe(runtime.homeDir, answer, {
        server: new WebSocketServer({
          noServer: true,
          maxPayload: MAX_FLEET_FRAME_BYTES,
        }),
      });
      countConnections(forServe);
    }
    const address = server.address();
    runtime.port = typeof address === "object" && address ? address.port : runtime.port;
    // Once for the computer, by its runner: Cortex has no agent apps of the user's.
    const onUsersComputer = runtime.role === "runner";
    // The folders ACP runs of a process that is gone left in the temp folder; before any run of this one starts.
    const acpTempDir = overrides?.acpTempDir === undefined ? tmpdir() : overrides.acpTempDir;
    if (acpTempDir && onUsersComputer) await sweepStaleAcpDirs(acpTempDir, isPidAlive);
    served.start();
    url = `http://${runtime.host}:${runtime.port}`;
    writeServerFile(runtime.homeDir, url, runtime.signIn ? publicOrigin(runtime.signIn, runtime.port) : undefined);
    if (runtime.signIn?.provider.kind === "passkey" && served.ctx().services.passkeys.count() === 0) {
      console.warn(
        `[${BRAND.id}] nobody can sign in yet: there is no passkey. Run ${SETUP_COMMAND} and open the link it prints.`,
      );
    }
    for (const { outward } of served.contexts()) outward?.start();
    await startsLast?.();
    ready = true;
    // Not awaited: Cortex is up whether or not this computer's runner is, and its log says why not.
    void served.localRunner?.start();
  } catch (error) {
    // It listens already. Left running it would take changes nobody expects of a server that didn't start, and keep the
    // port from the next try (ADR 0057).
    await close().catch((left: unknown) => console.warn(`[${BRAND.id}] couldn't close all of it: ${messageOf(left)}`));
    throw error;
  }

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
    localRunner: served.localRunner,
    close,
  };
}

/** A runner: a store for each board of the server it works for (fleet/runner/stores.ts), the machine API and the connection. */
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
      ctx.serverMoveHosting = hosting;
      ctx.outward = createOutward({
        file: createConnectionFile(runtime.homeDir),
        // How busy it is and the tasks it can start, for a board's pick on Any machine (ADR 0039).
        load: createLoadMeter(() =>
          freeSlotsOnMachine(
            stores.contexts().map((store) => ({
              boardId: store.runner?.boardId ?? null,
              services: store.services,
              seen: store.integrations.runnerHost.seenAgents,
            })),
            new Date(),
          ),
        ),
        serve: async (request, pairing) => all.fetch(request, undefined, pairing),
        // No board server runs beside a runner any more (ADR 0041): it may work for any Cortex.
        ...overrides?.runnerHost?.outward,
        ...(overrides?.log ? { log: overrides.log } : {}),
      });
    },
    ...(overrides?.log ? { log: overrides.log } : {}),
  });
  const ctx = stores.first;
  return {
    fetch: (request, env, pairing) => stores.fetch(request, env, pairing),
    start: () => {
      hosting.resume();
      stores.start();
    },
    close: () => {
      void hosting.close();
      stores.close();
    },
    contexts: () => stores.contexts(),
    ctx: () => ctx,
    boards: null,
    localRunner: null,
  };
}

/** A Cortex: every board on its list, each behind its own address (boards/front.ts). */
function serveBoards(runtime: Config, overrides?: IntegrationOverrides, service?: ServiceParts): Served {
  const web = runtime.webDist && existsSync(runtime.webDist) ? runtime.webDist : null;
  const withWeb = (app: Hono, board: string | null = null): BoardFetch => {
    if (web) serveWebApp(app, web, board);
    return (request, env) => app.fetch(request, env);
  };
  const runnerHere = runtime.localRunner ?? null;
  // One for them all, as they share the thread.
  const reads = createReadQueue();
  const host = openBoards({
    config: runtime,
    overrides,
    app: (ctx) => withWeb(createApp(ctx, reads), ctx.server?.boardId),
    closedApp: (boards, board) => withWeb(createClosedApp(boards, board), board.id),
    ownRunner: () => (runnerHere ? instanceIdOf(runnerHere.homeDir) : null),
    ...(runnerHere ? { ownRunnerDevice: connectionCredentialId(runnerHere.homeDir) } : {}),
    updateHere: service?.update ?? null,
    workHere: () => localRunner?.server()?.ctx.integrations.runnerHost.machineWorkInFlight() ?? 0,
  });
  const current = (): AppContext => {
    const [board] = host.readable();
    return (host.readable().find((b) => b.id === host.defaultId()) ?? board!).ctx;
  };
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
        take: (config) => {
          const letGo = takeDataFolder(config.homeDir);
          try {
            // After an update that went back without the runner's folder, which another runner had used on a newer version;
            // in the desktop app, after a background service that had updated itself past it.
            if ((service || runtime.startedBy === "desktop") && dataIsNewer(config)) {
              throw new Error(
                `its data in ${config.homeDir} was last used by a newer version, which this one could damage`,
              );
            }
            return letGo;
          } catch (error) {
            letGo();
            throw error;
          }
        },
        start: (config, letGo) => startServer(config, overrides, undefined, { cortex: () => front, letGo }),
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
    localRunner,
    serverMoves: host.serverMoves,
    reads,
  };
}
