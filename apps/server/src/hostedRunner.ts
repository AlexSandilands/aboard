import { isAbsolute } from "node:path";
import {
  SERVER_LAUNCHER_NAME,
  taskLabel,
  type HostedRunnerPairingCode,
  type HostedRunnerSetting,
  type HostedRunnerStatus,
  type JoinHostedRunnerInput,
  type UpdateHostedRunnerInput,
} from "@repo/contracts";
import type { AppContext } from "./app.ts";
import type { Boards } from "./boards/types.ts";
import { canonicalPath, isInside } from "./sail/worktrees.ts";
import { hostedRunnerConfig, hostedRunnerHome, type Config } from "./config.ts";
import { AppError } from "./errors.ts";
import { tailnetAddress } from "./http/addresses.ts";
import { createConnectionFile } from "./integrations/fleet/connectionFile.ts";
import { JoinError, joinBoard as joinBoardAt } from "./integrations/fleet/join.ts";
import { boardAddress, FleetClientError } from "./integrations/fleetClient.ts";
import type { RunnerHost } from "./integrations/types.ts";
import { messageOf } from "./integrations/util.ts";
import { withLogPrefix } from "./logging.ts";
import { mainCheckoutOf } from "./services/projects.ts";
import type { Services } from "./services/types.ts";

// A board that also runs tasks for another board (docs/features/fleet.md#a-board-that-is-also-a-runner).
// With "Let other machines run tasks here" on, the board's process starts a second server in the runner role: its
// own data dir (`<board data dir>/runner`), database, port, pairing and tokens, so nothing it holds for the other
// board is written to this board's tables, backups or stats. Agents on this machine still call the board's
// `127.0.0.1` MCP, which hands a call about a task the runner holds to the runner (`route`).
//
// The machine's background service may run a runner beside this board instead (service/supervisor.ts). Then this board
// starts none, and everything below is about that one.

/** A server this module started: the runner, with its context so the board can read who it works for. */
export interface HostedServer {
  url: string;
  homeDir: string;
  port: number;
  ctx: AppContext;
  /** Its store of each board it works for, the first one too (ADR 0037); `ctx` alone for one from before stores. */
  contexts?: () => AppContext[];
  close(): Promise<void>;
}

export interface HostedRunnerDeps {
  /** The board's config, as it runs (its port known). */
  board: Config;
  /** Every board of this server, none of which the runner works for. */
  boardInstanceIds: () => string[];
  /** This server's boards, which the runner reports to the server it works for (ADR 0037). */
  boards?: () => Boards;
  /** The default board, whose T3 token the runner uses. The setting itself is the server's, the same on each board. */
  boardServices: () => Services;
  /** startServer, passed in so this module needn't import the server that imports it. */
  start(config: Config): Promise<HostedServer>;
  /** The runner started, stopped or changed what it shows. */
  changed(): void;
  /** The runner of the background service this board is part of; null when that is switched off. */
  serviceRunner?: () => HostedServer | null;
  /**
   * Set while the service has its runner switched on, started or not. This board hosts none then: both listen on the same
   * port unless told otherwise, and the service's would never start.
   */
  serviceRunnerOn?: () => { problem: string | null } | null;
  /** The address of a runner this machine already has in another process, so there is never a second. */
  otherRunner?: () => Promise<string | null>;
  /** `joinBoard` (integrations/fleet/join.ts), for tests. */
  joinBoard?: typeof joinBoardAt;
  log?: Pick<Console, "info" | "warn">;
}

/** The instance ids of the boards a runner runs beside, in this process or this machine's service: never its own board's. */
export const boardsBeside = (
  config: Pick<Config, "hostedBy" | "besideBoards">,
  runnerHost: Pick<RunnerHost, "localBoard">,
): readonly string[] =>
  config.besideBoards?.() ?? (config.hostedBy ? [config.hostedBy] : (runnerHost.localBoard()?.instanceIds ?? []));

/** Where a call belongs. `ambiguous` carries the sentence to answer it with. */
export type HostedRoute = { to: "board" } | { to: "runner"; url: string } | { to: "ambiguous"; message: string };

/** What a call names, for `route`. */
export interface CallNames {
  /** Task references (`#42`, `E7`, a uuid). */
  tasks: readonly string[];
  /** Folders: a workspacePath, a session's cwd. */
  paths: readonly string[];
  projectIds: readonly string[];
}

export interface HostedRunner {
  status(): HostedRunnerStatus;
  /**
   * Saves the setting and starts, restarts or stops the runner to match. CONFLICT, changing nothing, when that would
   * stop or restart it with runs in flight, unless `force` is set.
   */
  configure(input: UpdateHostedRunnerInput): Promise<HostedRunnerStatus>;
  /** Gives the running runner the board's T3 token again, after the board's changed: both use the one T3 Code. */
  syncT3Token(): void;
  /**
   * Starts the runner when the setting is on, or stops it when the service has one: at the board's start, and again
   * when the service's runner is switched, starts or stops. A failure is kept in the status, not thrown.
   */
  start(): Promise<void>;
  /** A one-time code for another board. CONFLICT unless the runner is running. */
  pairingCode(): HostedRunnerPairingCode;
  /** Drops the board it works for: its token stops working at once. */
  unpair(): HostedRunnerStatus;
  /**
   * Joins the runner here to the board at `url` with a code from its Add machine, as `<id>-server connect` does,
   * switching it on first when it is off (and back off when the join fails). CONFLICT when it works for a board already,
   * or can't start; VALIDATION when the board refuses.
   */
  join(input: JoinHostedRunnerInput): Promise<HostedRunnerStatus>;
  /**
   * Which store a call on this server's MCP or API belongs to. `boards` are the boards the call may be for: the one whose
   * address it was sent to, or every one where the address names none.
   */
  route(names: CallNames, boards: readonly Services[]): HostedRoute;
  /** The runner this board started itself: whether it runs, and the runs that stopping it would end. */
  own(): { running: boolean; runs: number };
  /** Whether the runner runs now, so the board can tell its agents. */
  running(): boolean;
  close(): Promise<void>;
}

/**
 * Whether `path` is `dir` or inside it, both as the file system names them: a worktree reached through a symlink, or a
 * Windows short name (`RUNNER~1`) on one side and the long name git wrote on the other, still counts as inside.
 */
const inside = (dir: string, path: string): boolean =>
  isAbsolute(path) && isInside(canonicalPath(path), canonicalPath(dir));

export function createHostedRunner(deps: HostedRunnerDeps): HostedRunner {
  const log = deps.log ?? console;
  let server: HostedServer | null = null;
  /** The bind it was started with, to restart it when the setting changes. */
  let runningBind: HostedRunnerSetting["bind"] | null = null;
  let state: HostedRunnerStatus["state"] = "off";
  let error: string | null = null;
  let closed = false;
  // One start or stop at a time, in the order asked.
  let queue: Promise<void> = Promise.resolve();
  const port = () => deps.board.hostedRunnerPort ?? 0;
  const serviceRunner = () => deps.serviceRunner?.() ?? null;
  /** Whether the service sees to the runner here: switched on, or still finishing its runs. */
  const byService = () => serviceRunner() !== null || (deps.serviceRunnerOn?.() ?? null) !== null;
  const ownRuns = () => server?.ctx.integrations.runnerHost.machineWorkInFlight() ?? 0;
  /** The runner running here, whoever started it. */
  const active = () => serviceRunner() ?? server;
  const runnerHome = () => active()?.homeDir ?? hostedRunnerHome(deps.board);

  async function stop(): Promise<void> {
    const current = server;
    server = null;
    runningBind = null;
    if (current) await current.close();
  }

  async function apply(): Promise<void> {
    const setting = deps.boardServices().settings.hostedRunner();
    if (closed || !setting.enabled || byService()) {
      await stop();
      state = "off";
      error = null;
      deps.changed();
      return;
    }
    if (server && runningBind === setting.bind) return;
    await stop();
    state = "starting";
    error = null;
    deps.changed();
    try {
      const other = await deps.otherRunner?.();
      if (other) {
        throw new Error(
          `This machine already has a runner, at ${other}, and it has one at most. Stop it first ` +
            `(\`${SERVER_LAUNCHER_NAME} service uninstall\`), or use that one.`,
        );
      }
      const config = hostedRunnerConfig(deps.board, deps.boardInstanceIds, setting.bind, deps.boards);
      // Its lines go to the board's log, so they carry a prefix: everything the runner starts inherits it.
      const started = await withLogPrefix("[runner]", () => deps.start(config));
      if (closed || byService()) {
        await started.close();
        state = "off";
        deps.changed();
        return;
      }
      server = started;
      runningBind = setting.bind;
      state = "running";
      syncT3Token();
      log.info(`[runner] running tasks for another board on ${started.url} (data: ${config.homeDir})`);
    } catch (cause) {
      state = "failed";
      const message = messageOf(cause);
      error = /EADDRINUSE/.test(message)
        ? `Port ${port()} is in use, maybe by another runner on this machine. Stop it, or start this board with ` +
          "another runner port."
        : message;
      log.warn(`[runner] couldn't start: ${message}`);
    }
    deps.changed();
  }

  /** The same T3 Code serves both: the runner reaches it with the board's token, and knows what that allows. */
  function syncT3Token(): void {
    if (!server) return;
    const board = deps.boardServices().settings;
    const token = board.t3Token();
    const access = board.t3Access();
    const runnerSettings = server.ctx.services.settings;
    if (runnerSettings.t3Token() !== token) runnerSettings.update({ t3Token: token });
    if (runnerSettings.t3Access() !== access) runnerSettings.setT3Access(access);
  }

  /**
   * Whether `path` is the runner's work: one of its clones or worktrees in its data dir, or a worktree of one of its
   * clones made elsewhere (T3 Code makes a thread's worktree in its own folder).
   */
  const runnersPath = (path: string): boolean => {
    const home = runnerHome();
    if (inside(home, path)) return true;
    const checkout = isAbsolute(path) ? mainCheckoutOf(path) : null;
    return checkout !== null && inside(home, checkout.main);
  };

  const enqueue = (): Promise<void> => {
    queue = queue.then(apply, apply);
    return queue;
  };

  const runnerServices = (): Services => {
    const runner = active();
    if (!runner) throw new AppError("CONFLICT", "Other machines can't run tasks here: the setting is off.");
    return runner.ctx.services;
  };

  /** What `ref` names on each side: on the board, and as a task the runner holds or only refers to. */
  function lookup(
    ref: string,
    boards: readonly Services[],
  ): {
    board: { services: Services; id: string } | null;
    held: string | null;
    reference: string | null;
    runner: Services | null;
  } {
    const find = (services: Services): string | null => {
      try {
        return services.tasks.resolveId(ref);
      } catch {
        return null;
      }
    };
    let board: { services: Services; id: string } | null = null;
    for (const services of boards) {
      const id = find(services);
      if (!id) continue;
      board = { services, id };
      break;
    }
    // Any of the runner's stores: it hands the call on to the store of its board (runner/route.ts).
    const hosted = active();
    const stores = hosted ? (hosted.contexts?.() ?? [hosted.ctx]).map((ctx) => ctx.services) : [];
    for (const services of stores) {
      const runner = find(services);
      if (!runner) continue;
      const role = services.workingCopies.role(runner);
      return {
        board,
        held: role === "held" ? runner : null,
        reference: role === "held" ? null : runner,
        runner: services,
      };
    }
    return { board, held: null, reference: null, runner: null };
  }

  return {
    status() {
      const setting = deps.boardServices().settings.hostedRunner();
      const fromService = serviceRunner();
      const service = byService();
      const problem = fromService ? null : (deps.serviceRunnerOn?.()?.problem ?? null);
      const runner = fromService ?? server;
      const bind: HostedRunnerSetting["bind"] = fromService
        ? fromService.ctx.config.bind === "private"
          ? "private"
          : "loopback"
        : setting.bind;
      const services = runner?.ctx.services ?? null;
      const [pairing] = services?.fleetAuth.pairings() ?? [];
      const connection = runner?.ctx.outward?.status() ?? null;
      const tailnet = runner && (fromService ? bind : runningBind) === "private" ? tailnetAddress() : null;
      return {
        service,
        enabled: service || setting.enabled,
        bind,
        state: service ? (runner ? "running" : problem ? "failed" : "starting") : state,
        error: service ? (runner ? null : problem) : error,
        port: runner?.port ?? port(),
        url: runner?.url ?? null,
        tailscaleUrl: tailnet && runner ? `http://${tailnet}:${runner.port}` : null,
        instanceId: runner?.ctx.instanceId ?? null,
        name: services?.settings.get().machineName ?? null,
        board: pairing
          ? { ...pairing.board, pairedAt: pairing.pairedAt, lastUsedAt: pairing.lastUsedAt }
          : connection?.board
            ? { ...connection.board, pairedAt: null, lastUsedAt: null }
            : null,
        notConnected: connection?.board && connection.state !== "connected" ? (connection.error ?? "connecting") : null,
        heldTasks: services?.workingCopies.heldIds().length ?? 0,
        runsInFlight: runner?.ctx.integrations.runnerHost.machineWorkInFlight() ?? 0,
      };
    },

    async configure({ force, ...input }) {
      if (byService()) {
        throw new AppError(
          "CONFLICT",
          `This machine's background service runs the runner. Switch it on the machine: ` +
            `\`${SERVER_LAUNCHER_NAME} service runner off\`.`,
        );
      }
      const current = deps.boardServices().settings.hostedRunner();
      const next = { ...current, ...input };
      const runs = ownRuns();
      const stops = server !== null && (!next.enabled || next.bind !== runningBind);
      if (stops && runs > 0 && !force) {
        const owner = server!.ctx.services.fleetAuth.pairings()[0]?.board.name ?? "another board";
        throw new AppError(
          "CONFLICT",
          `${runs} run${runs === 1 ? "" : "s"} for ${owner} ${runs === 1 ? "is" : "are"} going here, and ` +
            `${next.enabled ? "restarting" : "stopping"} the runner ends ${runs === 1 ? "it" : "them"}. Wait for ` +
            `${runs === 1 ? "it" : "them"} to finish, or do it anyway.`,
        );
      }
      deps.boardServices().settings.setHostedRunner(next);
      await enqueue();
      return this.status();
    },

    start: enqueue,

    syncT3Token,

    pairingCode() {
      const services = runnerServices();
      const { code, expiresAt } = services.fleetAuth.createPairingCode();
      const status = this.status();
      return { code, expiresAt, url: status.url ?? `http://127.0.0.1:${port()}`, tailscaleUrl: status.tailscaleUrl };
    },

    unpair() {
      runnerServices().fleetAuth.revokeAll();
      active()?.ctx.outward?.disconnect();
      deps.changed();
      return this.status();
    },

    async join({ url, code }) {
      const settings = deps.boardServices().settings;
      const before = settings.hostedRunner();
      const switchedOn = !byService() && !before.enabled;
      if (switchedOn) {
        settings.setHostedRunner({ ...before, enabled: true });
        await enqueue();
      }
      const putBack = async () => {
        if (!switchedOn) return;
        settings.setHostedRunner(before);
        await enqueue();
      };
      const runner = active();
      if (!runner) {
        const now = this.status();
        await putBack();
        throw new AppError(
          "CONFLICT",
          now.error
            ? `This computer's runner couldn't start: ${now.error}`
            : "This computer's runner is still starting. Try again in a moment.",
        );
      }
      const owner = this.status().board;
      if (owner) {
        // Switched on only to join: left on, it would go back to work for the board it is paired with.
        await putBack();
        throw new AppError(
          "CONFLICT",
          `This computer already runs tasks for ${owner.name}, and a machine serves one board. Stop that first, under ` +
            "Settings › Fleet › This machine on this computer's board.",
        );
      }
      try {
        const joined = await (deps.joinBoard ?? joinBoardAt)(url, {
          code,
          machine: { instanceId: runner.ctx.instanceId, name: runner.ctx.services.settings.get().machineName },
          // Checked above: it works for no board.
          admit: () => {},
        });
        // The runner reads the file within seconds and connects (outward.ts), as after `connect`.
        createConnectionFile(runner.homeDir).write({
          url: boardAddress(url),
          token: joined.token,
          board: joined.board,
        });
        log.info(`[runner] joined ${joined.board.name} at ${url} as ${joined.name}`);
        deps.changed();
        const now = this.status();
        // Until the runner has read the file (every 2 seconds), it says nothing of the board yet.
        return now.board
          ? now
          : { ...now, board: { ...joined.board, pairedAt: null, lastUsedAt: null }, notConnected: "connecting" };
      } catch (cause) {
        await putBack();
        if (cause instanceof JoinError || cause instanceof FleetClientError)
          throw new AppError("VALIDATION", messageOf(cause));
        throw cause;
      }
    },

    route({ tasks, paths, projectIds }, boards) {
      const hosted = active();
      if (!hosted) return { to: "board" };
      const runner = { to: "runner" as const, url: hosted.url };
      // A folder in the runner's data dir is one of its clones or worktrees: whatever else the call names, it is
      // the other board's work.
      if (paths.some(runnersPath)) return runner;

      let board = false;
      let held = false;
      const both: Array<{ ref: string; here: { services: Services; id: string }; runner: Services }> = [];
      for (const ref of tasks) {
        const found = lookup(ref, boards);
        // A number on both boards is never guessed, whether the runner holds its task or only refers to it (the
        // epic or a blocker of a task it holds): one call could otherwise act on the wrong board's task.
        if ((found.held || found.reference) && found.board && found.runner)
          both.push({ ref, here: found.board, runner: found.runner });
        else if (found.held || found.reference) held = true;
        else if (found.board) board = true;
      }
      if (both.length > 0) {
        const lines = both.map(({ ref, here: found, runner: services }) => {
          const here = found.services.tasks.summary(found.id);
          const there = services.tasks.summary(services.tasks.resolveId(ref));
          const owner = services.fleetAuth.pairings()[0]?.board.name ?? "another board";
          const whose =
            services.workingCopies.role(there.id) === "held"
              ? `which this machine holds for ${owner}`
              : `on ${owner}, which a task this machine holds for it refers to`;
          return (
            `${taskLabel(here)} names two tasks: "${here.title}" on this board (id ${here.id}) and "${there.title}", ` +
            `${whose} (id ${there.id}).`
          );
        });
        return {
          to: "ambiguous",
          message: `CONFLICT: ${lines.join(" ")} Call again with the id of the one you mean.`,
        };
      }
      if (held && board) {
        return {
          to: "ambiguous",
          message:
            "CONFLICT: this call names tasks on this board and tasks this machine holds for another board. A call " +
            "acts on one board: make one call for each.",
        };
      }
      if (held) return runner;
      if (board) return { to: "board" };
      const runnerStores = (hosted.contexts?.() ?? [hosted.ctx]).map((ctx) => ctx.services);
      const runnerProject = projectIds.some((id) => {
        const has = (s: Services) => s.projects.list().some((p) => p.id === id);
        return runnerStores.some(has) && !boards.some(has);
      });
      return runnerProject ? runner : { to: "board" };
    },

    own: () => ({ running: server !== null, runs: ownRuns() }),

    running: () => active() !== null,

    async close() {
      closed = true;
      await enqueue();
    },
  };
}
