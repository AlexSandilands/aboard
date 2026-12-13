import { existsSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { relative, sep } from "node:path";
import { serve } from "@hono/node-server";
import { WebSocketServer } from "ws";
import { serveStatic } from "@hono/node-server/serve-static";
import type { Context } from "hono";
import { BRAND, MAX_FLEET_FRAME_BYTES, type PairedBoard } from "@repo/contracts";
import { createApp, type AppContext } from "./app.ts";
import type { Config } from "./config.ts";
import { createContext } from "./context.ts";
import { sweepStaleAcpDirs } from "./integrations/acp/driver.ts";
import { isPidAlive } from "./integrations/agentSessions.ts";
import type { IntegrationOverrides } from "./integrations/index.ts";
import { createConnectionFile } from "./integrations/fleet/connectionFile.ts";
import { createOutward } from "./integrations/fleet/outward.ts";
import { createHostedRunner } from "./hostedRunner.ts";
import { asConnected } from "./http/guard.ts";
import { acceptsPeer } from "./http/addresses.ts";
import { removeServerFile, runningServer, writeServerFile } from "./serverFile.ts";

const TRASH_PURGE_INTERVAL_MS = 60 * 60 * 1000;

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

/** Why a runner may not connect to `board`: it serves one board, and never the one it runs beside. */
function refusalOf(board: PairedBoard, paired: PairedBoard | null, own: string | null): string | null {
  if (board.instanceId === own) return "This is the board's own machine: its tasks already run here.";
  if (!paired || paired.instanceId === board.instanceId) return null;
  return `This machine is paired with another board (${paired.name}). Unpair it first: ${BRAND.id}-server pair revoke --all`;
}

export interface RunningServer {
  /** The bound port (differs from `config.port` when that was 0). */
  port: number;
  url: string;
  /** Stops pollers, closes the HTTP server (dropping open SSE streams) and the database. */
  close(): Promise<void>;
  /**
   * Registers what to do when a runner has updated itself and must be started again: the caller closes the server
   * and exits so that its service restarts it (integrations/fleet/selfUpdate.ts).
   */
  onRestart(restart: () => void): void;
  homeDir: string;
  /** What it runs on, for a board hosting a runner in its own process (hostedRunner.ts). */
  ctx: AppContext;
}

/** The two servers of a machine's background service (service/supervisor.ts), each null while it doesn't run. */
export interface ServiceParts {
  runner: () => RunningServer | null;
  server: () => RunningServer | null;
  /** Set while the runner is switched on, whether or not it runs yet; `problem` says why it can't start. */
  runnerOn: () => { problem: string | null } | null;
}

/**
 * Starts the full server: API, SSE, MCP, pollers and the built web app. Shared by the CLI (main.ts) and
 * the desktop shell, which runs the bundled server in a child process.
 */
export async function startServer(
  config: Config,
  overrides?: IntegrationOverrides,
  service?: ServiceParts,
): Promise<RunningServer> {
  // Copied because the Origin guard reads the port per request and port 0 is only known after listen.
  const runtime: Config = { ...config };
  const ctx: ReturnType<typeof createContext> = createContext(runtime, overrides);
  // A board may also run tasks for another board, in a second server in this process; off unless the user lets it.
  if (runtime.role === "board") {
    ctx.hostedRunner = createHostedRunner({
      board: runtime,
      boardInstanceId: ctx.instanceId,
      boardServices: () => ctx.services,
      // A hosted runner gets the same fakes, so a test's board and its runner reach nothing real.
      start: (runner) => startServer(runner, overrides),
      changed: () => ctx.bus.publish({ type: "runner.changed" }),
      ...(service ? { serviceRunner: service.runner, serviceRunnerOn: service.runnerOn } : {}),
      otherRunner: async () => {
        const found = runtime.otherRunnerHome ? await runningServer(runtime.otherRunnerHome) : null;
        return found?.health.role === "runner" ? found.url : null;
      },
    });
    // Nothing is published when a setting changes; the runner's copy of the T3 token follows the board's from here.
    const update = ctx.services.settings.update.bind(ctx.services.settings);
    const hosted = ctx.hostedRunner;
    ctx.services.settings.update = (input) => {
      const result = update(input);
      if (input.t3Token !== undefined) hosted.syncT3Token();
      return result;
    };
    const setT3Access = ctx.services.settings.setT3Access.bind(ctx.services.settings);
    ctx.services.settings.setT3Access = (access) => {
      setT3Access(access);
      hosted.syncT3Token();
    };
  }
  if (runtime.role === "runner") {
    const { fleetAuth } = ctx.services;
    if (service) {
      ctx.integrations.runnerHost.besideBoard(() => {
        const board = service.server()?.ctx;
        return board ? { instanceId: board.instanceId, ...board.integrations.asLocalBoard() } : null;
      });
    }
    ctx.outward = createOutward({
      file: createConnectionFile(runtime.homeDir),
      // Read when a call arrives, by when the app exists.
      serve: async (request, pairing) => app.fetch(asConnected(request, pairing)),
      refuse: (board) =>
        refusalOf(
          board,
          fleetAuth.pairings()[0]?.board ?? null,
          runtime.hostedBy ?? ctx.integrations.runnerHost.localBoard()?.instanceId ?? null,
        ),
      ...overrides?.runnerHost?.outward,
      ...(overrides?.log ? { log: overrides.log } : {}),
    });
  }
  const app = createApp(ctx);

  if (runtime.webDist && existsSync(runtime.webDist)) {
    const onFound = staticCacheControl(runtime.webDist);
    app.use("/*", serveStatic({ root: runtime.webDist, onFound }));
    // SPA fallback for client-side routes.
    app.get("*", serveStatic({ root: runtime.webDist, path: "index.html", onFound }));
  }

  const listen = (hostname: string) =>
    new Promise<Server>((resolve, reject) => {
      // Compression off, as `ws` has it: it costs memory per machine, and what is large (git bundles) doesn't shrink.
      const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_FLEET_FRAME_BYTES });
      const s = serve(
        {
          fetch: app.fetch,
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
    ctx.db.close();
    throw error;
  });

  const address = server.address();
  runtime.port = typeof address === "object" && address ? address.port : runtime.port;
  // Runs a previous process left going can't be finished; flag them whether or not Sail runs now. Those going on
  // a machine are read again there instead (fleet.md#after-a-restart).
  const recovered = ctx.services.sail.recover();
  // The trash keeps deleted tasks for the retention setting; past it they go for good, checked now and hourly. The
  // images' sweep goes with it: a runner that takes no uploads still drops what it kept of tasks it gave back.
  const purgeTrash = () => {
    try {
      ctx.services.tasks.purgeExpired();
    } catch (error) {
      console.error("Emptying the trash failed:", error);
    }
    try {
      ctx.services.attachments.sweep();
    } catch (error) {
      console.error("Cleaning up images failed:", error);
    }
  };
  purgeTrash();
  const trashTimer = setInterval(purgeTrash, TRASH_PURGE_INTERVAL_MS).unref();
  ctx.services.projects.ensureGeneral();
  // After an update, installed copies of the board skill catch up with the app. A hosted runner leaves that to the
  // board it runs in, which installs the same skills into the same folders.
  const onUsersComputer = runtime.role !== "cortex";
  if (!runtime.hostedBy && onUsersComputer) ctx.services.skillSync.syncAll();
  // The folders ACP runs of a process that is gone left in the temp folder; before any run of this one starts. A hosted
  // runner leaves it to the board it runs in, which shares its temp folder and its process id.
  const acpTempDir = overrides?.acpTempDir === undefined ? tmpdir() : overrides.acpTempDir;
  if (acpTempDir && !runtime.hostedBy && onUsersComputer) await sweepStaleAcpDirs(acpTempDir, isPidAlive);
  if (runtime.pollers) ctx.integrations.start();
  ctx.integrations.resumeImports();
  // Not a poller: it is how a task a machine holds stays the board's, so it runs whether or not the pollers do.
  if (runtime.role !== "runner") ctx.integrations.fleetSync.start();
  void ctx.integrations.reattach(recovered.reattach);
  const url = `http://${runtime.host}:${runtime.port}`;
  writeServerFile(runtime.homeDir, url);
  ctx.outward?.start();
  // Not awaited: the board is up whether or not its runner starts, which says why it didn't in Settings.
  void ctx.hostedRunner?.start();

  let closing: Promise<void> | null = null;
  return {
    port: runtime.port,
    url,
    homeDir: runtime.homeDir,
    onRestart: (restart) => ctx.integrations.runnerHost.onRestart(restart),
    ctx,
    close() {
      const stopBoard = () =>
        new Promise<void>((resolve) => {
          ctx.outward?.close();
          ctx.integrations.stop();
          clearInterval(trashTimer);
          removeServerFile(runtime.homeDir);
          server.close(() => {
            ctx.db.close();
            resolve();
          });
          // SSE streams never end on their own; without this close() waits for every open board tab.
          server.closeAllConnections();
        });
      // The runner it hosts first: it reads the board's settings as it stops.
      closing ??= (ctx.hostedRunner?.close() ?? Promise.resolve()).then(stopBoard, stopBoard);
      return closing;
    },
  };
}
