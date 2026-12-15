import { BRAND, SERVER_LAUNCHER_NAME } from "@repo/contracts";
import { localRunnerConfig, type Config, type LocalRunnerConfig } from "./config.ts";
import { createConnectionFile } from "./integrations/fleet/connectionFile.ts";
import { joinBoard as joinBoardAt } from "./integrations/fleet/join.ts";
import { boardAddress } from "./integrations/fleetClient.ts";
import { messageOf } from "./integrations/util.ts";
import { withLogPrefix } from "./logging.ts";
import type { RunningServer } from "./server.ts";
import type { JoinCodesService } from "./services/joinCodes.ts";

// This computer's runner, inside a Cortex's process (docs/features/cortex.md#this-computers-runner, ADR 0041).
// Cortex does nothing on its own computer, so the work that needs one goes to a runner here, as it would to one on any
// other machine: a second server in the runner role, with its own data dir and database. Cortex joins it to itself
// over loopback with a code it makes in-process, and the runner keeps the credential as `<id>-server connect` keeps
// one, so after a restart it connects again with it.

export type LocalRunnerState = "off" | "starting" | "running" | "failed";

export interface LocalRunnerStatus {
  state: LocalRunnerState;
  /** Why it isn't running, or what it works for other than this Cortex. */
  error: string | null;
  url: string | null;
}

export interface LocalRunner {
  status(): LocalRunnerStatus;
  /** The running runner, for tests and the server's own shutdown. */
  server(): RunningServer | null;
  /** Starts it, once Cortex listens, and joins it unless it has a credential. A failure is kept in the status. */
  start(): Promise<void>;
  close(): Promise<void>;
}

export interface LocalRunnerDeps {
  /** Cortex's config as it runs: its port is known once it listens. */
  cortex: Config;
  runner: LocalRunnerConfig;
  /** The instance ids of Cortex's boards: a runner whose connection names one of them works for this Cortex. */
  boardInstanceIds: () => readonly string[];
  /** The join codes of the board a machine joins at Cortex's own address, its default one. */
  joinCodes: () => JoinCodesService;
  /** startServer, passed in so this module needn't import the server that imports it. */
  start(config: Config): Promise<RunningServer>;
  /** The address of a runner that runs in this runner's data dir already, in another process. */
  otherRunner?: () => Promise<string | null>;
  /** `joinBoard` (integrations/fleet/join.ts), for tests. */
  joinBoard?: typeof joinBoardAt;
  log?: Pick<Console, "info" | "warn">;
}

export function createLocalRunner(deps: LocalRunnerDeps): LocalRunner {
  const log = deps.log ?? console;
  let server: RunningServer | null = null;
  let state: LocalRunnerState = "off";
  let error: string | null = null;
  let closed = false;
  let starting: Promise<void> | null = null;
  const cortexUrl = () => `http://127.0.0.1:${deps.cortex.port}`;

  /** Joins `runner` to this Cortex, unless it has a credential for it, or works for another server. */
  async function join(runner: RunningServer): Promise<void> {
    const file = createConnectionFile(runner.homeDir);
    const current = file.read();
    const url = cortexUrl();
    if (current) {
      if (deps.boardInstanceIds().includes(current.board.instanceId)) {
        // Started on another port this time: the same credential, at the address it has now.
        if (current.url !== boardAddress(url)) file.write({ ...current, url: boardAddress(url) });
        return;
      }
      // Its data dir stays when Cortex moves (ADR 0041), so it may work for a Cortex elsewhere now. Not taken from it.
      error = `It runs tasks for ${current.board.name} at ${current.url}, not for this Cortex.`;
      log.warn(`[runner] ${error} Stop that there (\`${SERVER_LAUNCHER_NAME} connect stop\`) to use it here.`);
      return;
    }
    const { code } = deps.joinCodes().create();
    const joined = await (deps.joinBoard ?? joinBoardAt)(url, {
      code,
      machine: { instanceId: runner.ctx.instanceId, name: runner.ctx.services.settings.get().machineName },
      // It works for no server: the file says so.
      admit: () => {},
    });
    // The runner reads the file within seconds and connects (outward.ts), as after `connect`.
    file.write({ url: boardAddress(url), token: joined.token, board: joined.board });
    log.info(`[runner] joined this Cortex as ${joined.name}`);
  }

  async function run(): Promise<void> {
    state = "starting";
    error = null;
    try {
      const other = await deps.otherRunner?.();
      if (other) {
        throw new Error(
          `This computer's runner already runs at ${other}, in another process, so ${BRAND.name} starts none of its ` +
            `own. Connect that one to this Cortex (\`${SERVER_LAUNCHER_NAME} connect ${cortexUrl()} <code>\`), or ` +
            "stop it and start Cortex again.",
        );
      }
      const config = localRunnerConfig(deps.cortex, deps.runner);
      // Its lines go to Cortex's log, so they carry a prefix: everything the runner starts inherits it.
      const started = await withLogPrefix("[runner]", () => deps.start(config));
      if (closed) {
        await started.close();
        state = "off";
        return;
      }
      server = started;
      log.info(`[runner] running this computer's tasks on ${started.url} (data: ${config.homeDir})`);
      await join(started);
      state = "running";
    } catch (cause) {
      state = "failed";
      const message = messageOf(cause);
      error = /EADDRINUSE/.test(message)
        ? `Port ${deps.runner.port} is in use, maybe by another runner on this computer. Stop it, or start Cortex ` +
          "with another runner port."
        : message;
      log.warn(`[runner] couldn't start: ${error}`);
    }
  }

  return {
    status: () => ({ state, error, url: server?.url ?? null }),
    server: () => server,
    start() {
      starting ??= run();
      return starting;
    },
    async close() {
      closed = true;
      await starting?.catch(() => {});
      const current = server;
      server = null;
      state = "off";
      await current?.close();
    },
  };
}
