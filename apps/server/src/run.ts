import { BRAND, brandEnv } from "@repo/contracts";
import { boardUrlOf, listeningOn, loadConfig, serviceConfigs } from "./config.ts";
import { refuseNewerData } from "./dataFolder.ts";
import { closeAndEnd, endThisProcess } from "./endProcess.ts";
import { linkCommandLine } from "./osService/commandLine.ts";
import { releaseInstall } from "./releaseInstall.ts";
import { messageOf } from "./integrations/util.ts";
import { foldersBeingRead } from "./fleet/runner/folderReads.ts";
import { takeUserPath } from "./fleet/runner/readiness.ts";
import { installLogStamp } from "./logging.ts";
import { startServer, type RunningServer, type ServiceParts } from "./server.ts";
import { createSupervisor } from "./osService/supervisor.ts";
import { createImageUpdate, type ImageUpdate } from "./updates/image.ts";
import { createServiceUpdate } from "./updates/service.ts";
import { RESTART_EXIT_CODE } from "./updates/trial.ts";

/** Set when running as an Electron utilityProcess; the desktop shell talks to us over it. */
interface ParentPort {
  postMessage(message: unknown): void;
  on(event: "message", listener: (event: { data: unknown }) => void): void;
}
const parentPort = (process as { parentPort?: ParentPort }).parentPort;

/** What names a folder that never answered in the log, of every way this process ends. */
const ENDING = { folders: foldersBeingRead };

/**
 * An error nobody caught ends the process, as Node does by itself: by `process.exit`, which a stuck read would hold up
 * (endProcess.ts). Nothing is waited for, as what is left of the process can't be trusted to go on.
 */
function endOnCrash(): void {
  process.on("uncaughtException", (error) => {
    console.error(`[${BRAND.id}] ended by an error nobody caught:`, error);
    void endThisProcess(1, { ...ENDING, waitMs: 0 });
  });
}

/**
 * Runs the server as this process until it is told to stop, in the role the environment and `args` name. Both
 * entrypoints use it: main.ts (a board or a runner) and apps/cortex.
 */
export async function runServer(env: NodeJS.ProcessEnv, args: readonly string[] = []): Promise<void> {
  // Only here: a one-shot command's output is read by scripts (self-update compares `--version` exactly).
  installLogStamp();
  // A promise of background work nobody awaited that rejects is a bug to log, not a reason to end the server and every
  // run it is following: without a handler, Node ends the process.
  process.on("unhandledRejection", (reason) => {
    console.error(`[${BRAND.id}] unhandled rejection in background work:`, reason);
  });
  endOnCrash();
  const config = loadConfig(env, args);
  if (parentPort) {
    refuseNewerData(config);
    // This process's own: whatever it starts, and looks for, goes by that one.
    await takeUserPath(process.env);
  }
  const update = config.image?.volume
    ? createImageUpdate({ dataDir: config.homeDir, level: config.image.level, env })
    : null;
  const parts = update ? imageParts(update, () => server) : undefined;
  let server: RunningServer;
  try {
    server = await startServer(config, undefined, parts);
  } catch (error) {
    if (!update?.onTrial()) throw error;
    // Its entry point starts it again, or puts the version before back (ADR 0060).
    update.didntStart(messageOf(error));
    console.error(`[${BRAND.id}] this new version didn't start:`, error);
    return endThisProcess(1, ENDING);
  }
  console.log(
    `[${BRAND.id}] listening on ${listeningOn(config, server.port)} in the ${config.role} role  (data: ${config.homeDir})`,
  );
  // A cloud server answers to the address it is signed in at and no other.
  const address = config.signIn?.origin ? boardUrlOf({ ...config, port: server.port }) : server.url;
  if (config.signIn?.provider.kind === "local") {
    // Loopback trust can't see a reverse proxy that adds none of the headers it looks for (nginx's plain `proxy_pass`
    // doesn't), and behind one every caller would be the owner (ADR 0041).
    console.warn(
      `[${BRAND.id}] sign-in is local: whatever calls ${address} from this computer is the owner, with nothing to ` +
        `sign in to. Don't put a reverse proxy in front of it: for that, start it with ${brandEnv("SIGN_IN")}=passkey, ` +
        "tailscale, oidc or workos.",
    );
  } else if (config.signIn) console.log(`[${BRAND.id}] sign in at ${address} (${config.signIn.provider.kind})`);
  console.log(`[${BRAND.id}] MCP endpoint: ${address}/mcp`);

  const shutdown = (code = 0) => closeAndEnd(() => server.close(), code, ENDING);
  // A runner that has put a new release in place exits with a failure code, which is what makes its service start
  // it again, now on that release.
  server.onRestart(() => void shutdown(RESTART_EXIT_CODE));
  // A server move (ADR 0043): this process starts the server again on the copy, and once the server moved away from
  // a Cortex on the owner's computer, it ends here, and the desktop app follows it to the new address.
  const onServerMove = () =>
    server.onServerMove({
      stopsAfterMove: config.signIn?.provider.kind === "local",
      relaunch: () => {
        void (async () => {
          const { port } = server;
          if (config.bucket) {
            // Litestream, above this process, watches the files the copy replaces: the image's entrypoint puts the copy
            // in before it starts it again, once the host has started the container again on this exit.
            console.log(`[${BRAND.id}] stopping to start again on the server move's copy, with its backups`);
            return shutdown(RESTART_EXIT_CODE);
          }
          await server.close();
          // On the port it had: the old Cortex finds it there.
          server = await startServer({ ...config, port }, undefined, parts);
          server.onRestart(() => void shutdown(RESTART_EXIT_CODE));
          onServerMove();
          console.log(`[${BRAND.id}] started again on the server move's copy, on ${listeningOn(config, server.port)}`);
        })().catch((error: unknown) => {
          console.error(`[${BRAND.id}] couldn't start again on the server move's copy:`, error);
          void endThisProcess(1, ENDING);
        });
      },
      stopHere: (url) => {
        console.log(`[${BRAND.id}] the server moved to ${url}: this one stops. Connect to it there.`);
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Electron MessagePortMain, not window.postMessage
        parentPort?.postMessage({ type: "server-moved", url });
        void shutdown();
      },
    });
  onServerMove();
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  parentPort?.on("message", ({ data }) => {
    if (data === "shutdown") void shutdown();
  });
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Electron MessagePortMain, not window.postMessage
  parentPort?.postMessage({ type: "ready", url: server.url });
}

/** What a Cortex in the image does about its own update; the entry point does the rest, between two servers (ADR 0060). */
function imageParts(update: ImageUpdate, server: () => RunningServer): ServiceParts {
  return {
    runner: () => null,
    onTrial: update.onTrial,
    opened: (boards) => {
      if (update.onTrial()) update.checkBoards(boards.all());
    },
    portComesFree: () => {
      if (!update.onTrial()) return false;
      update.askForPort();
      return true;
    },
    started: () => {
      if (update.onTrial()) update.succeeded();
    },
    update: {
      ...update,
      // oxlint-disable-next-line typescript/require-await -- asking may throw, which its caller waits for as a rejection
      async apply(version) {
        update.ask(version, server().boards!.all());
        // The host starts the container again after a failure, and the entry point goes on from what was asked.
        void closeAndEnd(() => server().close(), RESTART_EXIT_CODE, ENDING);
      },
    },
  };
}

/**
 * Runs this machine's background service as this process until it is told to stop: the runner and this computer's
 * Cortex, whichever are switched on (osService/supervisor.ts).
 */
export async function runService(env: NodeJS.ProcessEnv): Promise<void> {
  installLogStamp();
  endOnCrash();
  const configs = serviceConfigs(env);
  const install = releaseInstall({ env });
  if (install) linkCommandLine(install.root);
  const update = install
    ? createServiceUpdate({
        install,
        homes: () => ({ cortex: configs.cortex().homeDir, runner: configs.runner.homeDir }),
      })
    : null;
  let stopping = false;
  // The service starts us again only after a failure. A new version on trial that ends as if all were well (nothing left
  // to do, say) would leave the computer without a Cortex, on neither version.
  process.on("exit", (code) => {
    if (code === 0 && !stopping && update?.underWay()) process.exitCode = RESTART_EXIT_CODE;
  });
  const supervisor = createSupervisor({
    ...configs,
    update,
    start: (config, parts) => startServer(config, undefined, parts),
    // As in runServer: a failure code is what makes systemd start it again, now on the new release.
    onRestart: () => void shutdown(RESTART_EXIT_CODE),
  });
  function shutdown(code = 0) {
    stopping = true;
    return closeAndEnd(() => supervisor.close(), code, ENDING);
  }
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  await supervisor.start();
}
