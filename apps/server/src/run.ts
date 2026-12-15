import { BRAND, brandEnv } from "@repo/contracts";
import { boardUrlOf, loadConfig, serviceConfigs } from "./config.ts";
import { RESTART_EXIT_CODE } from "./integrations/fleet/selfUpdate.ts";
import { installLogStamp } from "./logging.ts";
import { startServer } from "./server.ts";
import { createSupervisor } from "./service/supervisor.ts";

/** Set when running as an Electron utilityProcess; the desktop shell talks to us over it. */
interface ParentPort {
  postMessage(message: unknown): void;
  on(event: "message", listener: (event: { data: unknown }) => void): void;
}
const parentPort = (process as { parentPort?: ParentPort }).parentPort;

/**
 * Runs the server as this process until it is told to stop, in the role the environment and `args` name. Both
 * entrypoints use it: main.ts (a board or a runner) and apps/cortex.
 */
export async function runServer(env: NodeJS.ProcessEnv, args: readonly string[] = []): Promise<void> {
  // Only here: a one-shot command's output is read by scripts (self-update compares `--version` exactly).
  installLogStamp();
  const config = loadConfig(env, args);
  const server = await startServer(config);
  const role = config.role === "board" ? "" : ` in the ${config.role} role`;
  console.log(`[${BRAND.id}] listening on ${server.url}${role}  (data: ${config.homeDir})`);
  // A cloud server answers to the address it is signed in at and no other.
  const address = config.signIn ? boardUrlOf({ ...config, port: server.port }) : server.url;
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

  async function shutdown(code = 0) {
    await server.close();
    process.exit(code);
  }
  // A runner that has put a new release in place exits with a failure code, which is what makes its service start
  // it again, now on that release.
  server.onRestart(() => void shutdown(RESTART_EXIT_CODE));
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  parentPort?.on("message", ({ data }) => {
    if (data === "shutdown") void shutdown();
  });
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Electron MessagePortMain, not window.postMessage
  parentPort?.postMessage({ type: "ready", url: server.url });
}

/**
 * Runs this machine's background service as this process until it is told to stop: the runner and the local server,
 * whichever are switched on (service/supervisor.ts).
 */
export async function runService(env: NodeJS.ProcessEnv): Promise<void> {
  installLogStamp();
  const supervisor = createSupervisor({
    ...serviceConfigs(env),
    start: (config, parts) => startServer(config, undefined, parts),
    // As in runServer: a failure code is what makes systemd start it again, now on the new release.
    onRestart: () => void shutdown(RESTART_EXIT_CODE),
  });
  async function shutdown(code = 0) {
    await supervisor.close();
    process.exit(code);
  }
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  await supervisor.start();
}
