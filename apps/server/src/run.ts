import { BRAND } from "@repo/contracts";
import { loadConfig } from "./config.ts";
import { RESTART_EXIT_CODE } from "./integrations/fleet/selfUpdate.ts";
import { installLogStamp } from "./logging.ts";
import { startServer } from "./server.ts";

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
  console.log(`[${BRAND.id}] MCP endpoint: ${server.url}/mcp`);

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
