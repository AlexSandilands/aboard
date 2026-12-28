import { BRAND, SERVER_LAUNCHER_NAME } from "@repo/contracts";
import { localRunnerConfig, type Config, type LocalRunnerConfig } from "./config.ts";
import { createConnectionFile, type StoredConnection } from "./fleet/runner/connectionFile.ts";
import { joinBoard as joinBoardAt } from "./fleet/runner/join.ts";
import { boardAddress } from "./fleet/shared/addresses.ts";
import { messageOf } from "./integrations/util.ts";
import { withLogPrefix } from "./logging.ts";
import { publicOrigin } from "./signInConfig.ts";
import type { RunningServer } from "./server.ts";
import type { JoinCodesService } from "./services/machines/joinCodes.ts";

// This computer's runner, inside a Cortex's process (docs/features/cortex.md#this-computers-runner, ADR 0041).
// Cortex does nothing on its own computer, so the work that needs one goes to a runner here, as it would to one on any
// other machine: a second server in the runner role, with its own data dir and database. Cortex joins it to itself
// over loopback with a code it makes in-process, and the runner keeps the credential as `<id>-server connect` keeps
// one, so after a restart it connects again with it. Cortex is in the same process, so it checks that credential itself
// and joins the runner again when it no longer works here.

export type LocalRunnerState = "off" | "starting" | "running" | "failed";

export interface LocalRunnerStatus {
  state: LocalRunnerState;
  /** Why it isn't running: Cortex's log says the same. */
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
  /** Whether `token` is a runner's credential at the board with this instance id, of this Cortex's. */
  verifiesHere(instanceId: string, token: string): boolean;
  /** The join codes of the board a machine joins at Cortex's own address, its default one. */
  joinCodes: () => JoinCodesService;
  /**
   * A server move's copy runs in Cortex and waits for the old one to let go (ADR 0043): the runner keeps connecting where
   * it did, as that is how a Move back's old Cortex reaches this one, and follows when it is told the server is here.
   */
  serverMoveWaiting?: () => boolean;
  /**
   * Takes the runner's data folder, before anything in it is looked at for this Cortex: its connection is another
   * runner's when that has it. Returns what lets go of it. Throws when it is taken, or its data isn't for this version.
   */
  take(config: Config): () => void;
  /**
   * startServer, passed in so this module needn't import the server that imports it. The folder is the server's from here:
   * it lets go once it has closed, or when it couldn't start.
   */
  start(config: Config, letGo: () => void): Promise<RunningServer>;
  /** The address of a runner that runs in this runner's data dir already, in another process. */
  otherRunner?: () => Promise<string | null>;
  /** `joinBoard` (fleet/runner/join.ts), for tests. */
  joinBoard?: typeof joinBoardAt;
  /** How long it waits before it tries a failed join again, by how many failed in a row; for tests. */
  joinRetryMs?: (failures: number) => number;
  log?: Pick<Console, "info" | "warn">;
}

/** 5 seconds, doubling to at most 5 minutes. */
const joinRetryMs = (failures: number): number => Math.min(5_000 * 2 ** (failures - 1), 5 * 60_000);

export function createLocalRunner(deps: LocalRunnerDeps): LocalRunner {
  const log = deps.log ?? console;
  let server: RunningServer | null = null;
  let state: LocalRunnerState = "off";
  let error: string | null = null;
  let closed = false;
  let starting: Promise<void> | null = null;
  /** Joins that failed in a row, and the timer that tries again. */
  let joinFailures = 0;
  let retry: NodeJS.Timeout | null = null;
  // Where the runner reaches Cortex: the address Cortex's guard answers. With `local` that is this computer's; with
  // another sign-in it is the public one, through the proxy in front of it, as for a runner anywhere else.
  const cortexUrl = () => {
    const { signIn, port } = deps.cortex;
    return signIn && signIn.provider.kind !== "local" ? publicOrigin(signIn, port) : `http://127.0.0.1:${port}`;
  };

  /**
   * What to do with the connection the runner's home has: keep it (at Cortex's address now), join afresh, or leave the
   * runner alone because it works for another server. Read before the runner starts, so that it never connects there.
   */
  function connectionPlan(): { keep: StoredConnection; stay?: true } | { join: true } | { elsewhere: string } {
    const file = createConnectionFile(deps.runner.homeDir);
    const current = file.read();
    if (!current) return { join: true };
    if (deps.serverMoveWaiting?.()) return { keep: current, stay: true };
    if (deps.verifiesHere(current.board.instanceId, current.token)) return { keep: current };
    // Ours, or at our own address, and refused: revoked, or Cortex's data started again. Nobody can follow "run the
    // connect command" for a runner inside Cortex, so it joins again by itself.
    const ours = deps.boardInstanceIds().includes(current.board.instanceId);
    if (ours || current.url === boardAddress(cortexUrl())) {
      file.remove();
      return { join: true };
    }
    // Its data dir stays when Cortex moves (ADR 0041), so it may work for a Cortex elsewhere now. Not taken from it.
    return {
      elsewhere:
        `This computer's runner (${deps.runner.homeDir}) runs tasks for ${current.board.name} at ${current.url}, not ` +
        `for this Cortex, so ${BRAND.name} starts none of its own. Stop that there (\`${SERVER_LAUNCHER_NAME} connect stop\`) ` +
        "and start Cortex again to use it here.",
    };
  }

  /** Joins `runner` to this Cortex with a code made here, as `connect` would. */
  async function join(runner: RunningServer): Promise<void> {
    const url = cortexUrl();
    const { code } = deps.joinCodes().create({ thisComputer: true });
    const joined = await (deps.joinBoard ?? joinBoardAt)(url, {
      code,
      machine: { instanceId: runner.ctx.instanceId, name: runner.ctx.services.settings.get().machineName },
      // It works for no server: the file says so.
      admit: () => {},
    });
    // The runner reads the file within seconds and connects (outward.ts), as after `connect`.
    createConnectionFile(runner.homeDir).write({ url: boardAddress(url), token: joined.token, board: joined.board });
    log.info(`[runner] joined this Cortex as ${joined.name}`);
  }

  async function run(): Promise<void> {
    state = "starting";
    error = null;
    /** Of the folder, while no server has it. */
    let letGo = () => {};
    try {
      const other = await deps.otherRunner?.();
      if (other) {
        throw new Error(
          `This computer's runner already runs at ${other}, in another process, so ${BRAND.name} starts none of its ` +
            "own. Stop that one and start Cortex again: Cortex joins this computer's runner itself, and a code can't.",
        );
      }
      const config = localRunnerConfig(deps.cortex, deps.runner);
      letGo = deps.take(config);
      const plan = connectionPlan();
      if ("elsewhere" in plan) throw new Error(plan.elsewhere);
      // Started on another port this time: the same credential, at the address it has now.
      const address = boardAddress(cortexUrl());
      if ("keep" in plan && !plan.stay && plan.keep.url !== address) {
        createConnectionFile(config.homeDir).write({ ...plan.keep, url: address });
      }
      // Its lines go to Cortex's log, so they carry a prefix: everything the runner starts inherits it.
      const started = await withLogPrefix("[runner]", () => deps.start(config, letGo));
      letGo = () => {};
      if (closed) {
        await started.close();
        state = "off";
        return;
      }
      server = started;
      log.info(`[runner] running this computer's tasks on ${started.url} (data: ${config.homeDir})`);
      if ("join" in plan) {
        try {
          await join(started);
        } catch (cause) {
          // A runner joined to nothing serves nobody: it stops, and the join is tried again after a wait.
          server = null;
          await started.close().catch(() => {});
          joinFailures += 1;
          const wait = (deps.joinRetryMs ?? joinRetryMs)(joinFailures);
          if (!closed) {
            retry = setTimeout(() => {
              retry = null;
              starting = run();
            }, wait);
            retry.unref();
          }
          throw new Error(
            `couldn't join this Cortex (tried again in ${Math.round(wait / 1000)}s): ${messageOf(cause)}`,
            {
              cause,
            },
          );
        }
      }
      joinFailures = 0;
      state = "running";
    } catch (cause) {
      letGo();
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
      if (retry) clearTimeout(retry);
      retry = null;
      await starting?.catch(() => {});
      const current = server;
      server = null;
      state = "off";
      await current?.close();
    },
  };
}
