import {
  AgentHarness,
  BOARD_ACCESS_OPERATION,
  BoardConnectResult,
  boardSwitchedOff,
  CLOUD_MCP_NAME,
  heldForUpdateReason,
  type MachineBoardAccess,
  type ProviderAttention,
  type QuietProviderInput,
  reachesBoard,
  someAgentOnBoard,
  t3StateBlocker,
  type ThreadsBlocked,
  mcpCommand,
  PROVIDERS,
  providerActive,
  type ProviderBoardAccess,
  type ProviderId,
  providerOffered,
} from "@repo/contracts";
import type { z } from "zod";
import type { EventBus } from "../../bus.ts";
import type { MachineRecord } from "../../db/repos/fleet.ts";
import { AppError } from "../../errors.ts";
import { messageOf, type Logger } from "../../integrations/util.ts";
import type { BoardAccessRow } from "../../services/access/boardAccess.ts";
import type { Services } from "../../services/types.ts";
import type { FleetIntegration } from "./index.ts";
import type { MachineProvidersIntegration } from "./machineProviders.ts";
import type { RemoteWork } from "./remoteWork.ts";

// Cortex's side of board access (docs/features/mcp.md#board-access): when a provider is switched on it has each machine
// that has its CLI add the board to it (`board.access`), once, and take that out again when it is switched off. A
// machine that is away, joins later or gets the CLI later is reached when it is there. Connect does the rest. The skills
// go with the same switch, sent by skillSyncs.ts.

/** A machine whose connection comes and goes isn't tried again each time for what failed there. */
const RETRY_EVERY_MS = 30 * 60_000;
/** How often the settings are sent before a machine is asked, while they keep changing. */
const SETTINGS_TRIES = 5;

type BoardAccessArgs = z.input<typeof BOARD_ACCESS_OPERATION.args>;

export interface BoardAccesses {
  /** Each of the board's machines, with how every provider stands there. */
  list(): MachineBoardAccess[];
  /**
   * Connects one provider on one machine now (the Connect button). Resolves once the machine answered; what failed
   * there is in the provider's `error`. Throws CONFLICT where it can't be asked.
   */
  connect(machineId: string, provider: ProviderId): Promise<MachineBoardAccess>;
  /** Don't remind me for a provider on a machine, or taking that back. Connect takes it back too. */
  setQuiet(machineId: string, provider: ProviderId, input: QuietProviderInput): MachineBoardAccess;
  /** Why T3 Code threads can't start on a machine that is ready for work, from what it last said; null when they can. */
  threadsBlocked(machineId: string): ThreadsBlocked | null;
  /**
   * The machine is connected, or takes work again after an update of Cortex was cancelled: what it missed is done, and
   * what failed there is tried again.
   */
  connected(machineId: string): void;
  /** The providers switched on changed, or what a machine has: only that machine when it is named. */
  changed(machineId?: string): void;
  /** Something about the machines changed: ends Don't remind me for each trouble that is over. */
  forgetQuiet(): void;
  /** Settles once nothing is under way; for tests. */
  idle(): Promise<void>;
  stop(): void;
}

/** What is under way on each machine, by `instanceId|provider`: shared by the server's boards, which each have one of these. */
interface Running {
  jobs: Map<string, { action: "connect" | "disconnect"; done: Promise<void> }>;
  /** Tells each board's open pages. */
  tell: Set<() => void>;
}
const runningOn = new WeakMap<object, Running>();

export function createBoardAccesses(deps: {
  services: () => Services;
  fleet: Pick<FleetIntegration, "isConnected" | "can" | "t3Of">;
  work: Pick<RemoteWork, "taskless" | "syncSettings" | "clisCurrent">;
  providers: Pick<MachineProvidersIntegration, "read">;
  bus: EventBus;
  now?: () => number;
  log?: Logger;
}): BoardAccesses {
  const log = deps.log ?? console;
  const now = deps.now ?? Date.now;
  const store = () => deps.services().boardAccess;
  const tell = () => deps.bus.publish({ type: "fleet.changed" });
  let stopped = false;
  /** Found at first use: the services are built after this. */
  const running = (): Running => {
    const { server } = store();
    const shared = runningOn.get(server) ?? { jobs: new Map(), tell: new Set() };
    runningOn.set(server, shared);
    if (!stopped) shared.tell.add(tell);
    return shared;
  };
  const changed = () => running().tell.forEach((each) => each());
  const machines = (): MachineRecord[] => deps.services().fleet.list();
  const { isConnected } = deps.fleet;
  /** One that starts nothing until its server has restarted: `connected` is called for it once it is let go. */
  const held = (machineId: string) => deps.services().fleet.heldForUpdate(machineId);
  const canAsk = (machineId: string) =>
    deps.fleet.can(machineId, "boardAccess") === true && isConnected(machineId) && !held(machineId);

  const reported = (machineId: string) => {
    const part = deps.services().fleet.report(machineId).providers;
    return part?.ok ? { readAt: part.readAt, ...part.value } : null;
  };
  const cliFound = (machineId: string, provider: AgentHarness): boolean =>
    reported(machineId)?.providers.find((p) => p.id === provider)?.cli?.found ?? false;

  /** Each harness' login as a machine reports it. Antigravity's isn't reported. */
  const loginOf = (machine: MachineRecord, provider: AgentHarness) => {
    const login = provider === "claude-code" ? "claude" : provider;
    return machine.logins?.find((l) => l.name === login)?.state;
  };

  /** From what is held already, as every open window asks: nothing while the machine is away or hasn't said. */
  const attentionOf = (
    machine: MachineRecord,
    provider: AgentHarness,
    state: ProviderBoardAccess["state"],
  ): ProviderAttention[] => {
    if (!isConnected(machine.id) || !providerActive(deps.services().settings.get(), provider)) return [];
    const cli = reported(machine.id)?.providers.find((p) => p.id === provider)?.cli;
    if (!cli) return [];
    // Nothing on PATH is one the machine doesn't have; a path set by hand, or a command that fails, is a fault.
    if (!cli.found) {
      return cli.path !== null || deps.services().fleet.cliPaths(machine.id)?.[provider] ? ["cli"] : [];
    }
    return [
      ...(loginOf(machine, provider) === "logged-out" ? (["login"] as const) : []),
      ...(state === "not-connected" || state === "failed" ? (["board"] as const) : []),
    ];
  };

  const threadsBlocked = (machineId: string): ThreadsBlocked | null => {
    if (!isConnected(machineId) || !providerActive(deps.services().settings.get(), "t3-code")) return null;
    const t3 = deps.fleet.t3Of(machineId);
    if (!t3) return null;
    const off = t3StateBlocker(t3);
    if (off) return { why: off, fix: "t3" };
    const report = reported(machineId);
    return report && !someAgentOnBoard(report)
      ? { why: "its agents aren't connected to the board", fix: "providers" }
      : null;
  };

  const providerView = (machine: MachineRecord, provider: AgentHarness): ProviderBoardAccess => {
    const report = reported(machine.id);
    const status = report?.providers.find((p) => p.id === provider);
    const row = store().get(machine.instanceId, provider);
    const listed = reachesBoard(status?.mcp);
    // Done since the machine last said what it has.
    const newer = row !== null && (!report || row.at >= report.readAt);
    const state: ProviderBoardAccess["state"] =
      running().jobs.get(`${machine.instanceId}|${provider}`)?.action === "connect"
        ? "connecting"
        : !status?.cli?.found
          ? "absent"
          : row?.state === "failed" && (newer || !listed)
            ? "failed"
            : listed || (newer && row.state === "connected")
              ? "connected"
              : "not-connected";
    const off = state === "not-connected" || state === "failed" ? status?.mcp?.switchedOff : undefined;
    const free = status?.mcp?.freeName;
    const attention = attentionOf(machine, provider, state);
    return {
      provider,
      state,
      // One that was there already isn't in the row, so it is as the machine last said.
      name: state !== "connected" ? null : ((newer ? row.added?.name : null) ?? status?.mcp?.name ?? null),
      error: off ? boardSwitchedOff(provider, off) : state === "failed" ? (row?.error ?? null) : null,
      command: report && !off ? mcpCommand(provider, free ?? CLOUD_MCP_NAME, report.mcpUrl) : null,
      nameUnchecked: free === undefined,
      attention,
      quiet: store()
        .quiet(machine.instanceId, provider)
        .filter((trouble) => attention.includes(trouble)),
    };
  };

  const viewOf = (machine: MachineRecord): MachineBoardAccess => ({
    machineId: machine.id,
    machineName: machine.name,
    needsUpdate: deps.fleet.can(machine.id, "boardAccess") === false,
    providers: AgentHarness.options.filter(providerOffered).map((provider) => providerView(machine, provider)),
    threadsBlocked: threadsBlocked(machine.id),
  });

  /** Runs one change on a machine, unless one is under way there for the provider: that one is what is waited for. */
  const run = (
    machine: MachineRecord,
    provider: AgentHarness,
    action: "connect" | "disconnect",
    work: (row: BoardAccessRow | null) => Promise<BoardAccessRow | null>,
  ): Promise<void> => {
    const key = `${machine.instanceId}|${provider}`;
    const going = running().jobs.get(key);
    if (going) return going.done;
    const row = store().get(machine.instanceId, provider);
    const done = (async () => {
      let next: BoardAccessRow | null;
      try {
        next = await work(row);
      } catch (error) {
        const said = messageOf(error);
        // Held back between the look and the send: nothing was asked there, so nothing is kept of it.
        if (said === heldForUpdateReason(machine.name)) throw error;
        next = {
          state: action === "connect" ? "failed" : "leaving",
          added: row?.added ?? null,
          error: said,
          at: new Date(now()).toISOString(),
        };
        const what = action === "connect" ? "connect" : "disconnect";
        log.warn(`[board access] couldn't ${what} ${PROVIDERS[provider].label} on ${machine.name}: ${said}`);
      }
      store().set(machine.instanceId, provider, next);
    })().finally(() => {
      running().jobs.delete(key);
      changed();
      // What the machine has now, for its own page, and the switch may have moved meanwhile.
      if (isConnected(machine.id)) {
        void deps.providers.read({ machineId: machine.id, parts: ["providers"], refresh: true }).catch(() => {});
      }
      reconcile(machine);
    });
    running().jobs.set(key, { action, done });
    changed();
    return done;
  };

  /**
   * Asks the machine, once it is known to have the CLI paths set for it: it runs the CLI at the one it has, so one that
   * may still have the path from before isn't asked (as reading its CLIs, machineProviders.ts).
   */
  const ask = async (machine: MachineRecord, args: BoardAccessArgs): Promise<unknown> => {
    let failed: string | null = null;
    // Again where another change of the settings (the next provider switched on) was on its way as this one arrived.
    for (let tries = 0; tries < SETTINGS_TRIES && failed === null; tries++) {
      failed = await deps.work.syncSettings(machine.id).then(() => null, messageOf);
      if (deps.work.clisCurrent(machine.id)) {
        return deps.work.taskless(machine.id, { scope: "machine" }, BOARD_ACCESS_OPERATION, args);
      }
    }
    throw new AppError("CONFLICT", failed ?? `${machine.name} may not have the CLI paths set for it yet; try again`);
  };

  const connectOn = (machine: MachineRecord, provider: AgentHarness): Promise<void> =>
    run(machine, provider, "connect", async (row) => {
      const answer = await ask(machine, { action: "connect", provider, ours: row?.added ?? null });
      return {
        state: "connected",
        added: BoardConnectResult.parse(answer).ours,
        error: null,
        at: new Date(now()).toISOString(),
      };
    });

  const disconnectOn = (machine: MachineRecord, provider: AgentHarness): Promise<void> =>
    run(machine, provider, "disconnect", async (row) => {
      if (row?.added) {
        await ask(machine, { action: "disconnect", provider, entry: row.added });
      }
      return null;
    });

  /** One nobody waits for: what failed on the machine is kept in its row, and anything else is for the log. */
  const inBackground = (work: Promise<void>) =>
    void work.catch((error: unknown) => log.warn(`[board access] ${messageOf(error)}`));

  /** Does what the switches ask of a machine and it hasn't had. `retry`: what failed there a while ago as well. */
  const reconcile = (machine: MachineRecord, { retry = false } = {}): void => {
    if (!canAsk(machine.id)) return;
    const settings = deps.services().settings.get();
    const auto = store().auto();
    // One that joined gets every provider that is on, whenever that was switched on.
    const joined = store().joined(machine.instanceId);
    for (const provider of AgentHarness.options.filter(providerOffered)) {
      const row = store().get(machine.instanceId, provider);
      const due = retry && row !== null && now() - Date.parse(row.at) >= RETRY_EVERY_MS;
      if (providerActive(settings, provider)) {
        const wanted = (joined || auto.includes(provider)) && (row === null || (row.state !== "connected" && due));
        // Switched on again before it was taken out: Cortex still answers for what is there.
        const kept = row?.state === "leaving";
        if ((wanted || kept) && cliFound(machine.id, provider)) inBackground(connectOn(machine, provider));
      } else if (row && (row.state !== "leaving" || due)) {
        inBackground(disconnectOn(machine, provider));
      }
    }
  };

  /** Whether a trouble is known to be over: a login that couldn't be checked, or a machine that hasn't said, isn't. */
  const isOver = (machine: MachineRecord, provider: AgentHarness, trouble: ProviderAttention): boolean => {
    if (trouble === "login") return loginOf(machine, provider) === "ok";
    if (trouble === "cli") return cliFound(machine.id, provider);
    return providerView(machine, provider).state === "connected";
  };

  /** Don't remind me ends with the trouble it was for, so the next one shows. */
  const forgetQuiet = (): void => {
    if (!store().anyQuiet()) return;
    const settings = deps.services().settings.get();
    for (const machine of machines().filter((m) => isConnected(m.id))) {
      for (const provider of AgentHarness.options.filter((p) => providerActive(settings, p))) {
        const quiet = store().quiet(machine.instanceId, provider);
        const left = quiet.filter((trouble) => !isOver(machine, provider, trouble));
        if (left.length < quiet.length) store().setQuiet(machine.instanceId, provider, left);
      }
    }
  };

  const recordOf = (machineId: string): MachineRecord => deps.services().fleet.get(machineId);

  return {
    list: () => machines().map(viewOf),

    async connect(machineId, id) {
      const machine = recordOf(machineId);
      const provider = AgentHarness.safeParse(id).data;
      const { label } = PROVIDERS[id];
      if (!provider || !providerOffered(provider)) {
        throw new AppError("VALIDATION", `${label} uses the board access of the agent it runs`);
      }
      if (!providerActive(deps.services().settings.get(), provider)) {
        throw new AppError("CONFLICT", `Switch ${label} on first`);
      }
      if (deps.fleet.can(machineId, "boardAccess") === false) {
        throw new AppError("CONFLICT", `${machine.name} runs a version that can't connect ${label}; update it first`);
      }
      if (!isConnected(machineId)) throw new AppError("CONFLICT", `${machine.name} isn't connected`);
      if (held(machineId)) throw new AppError("CONFLICT", heldForUpdateReason(machine.name));
      store().setQuiet(
        machine.instanceId,
        provider,
        store()
          .quiet(machine.instanceId, provider)
          .filter((trouble) => trouble !== "board"),
      );
      await connectOn(machine, provider);
      return viewOf(machine);
    },

    setQuiet(machineId, id, { trouble, quiet }) {
      const machine = recordOf(machineId);
      const provider = AgentHarness.safeParse(id).data;
      if (!provider || !providerOffered(provider)) {
        throw new AppError("VALIDATION", `Nothing reminds of ${PROVIDERS[id].label}`);
      }
      // One that is over by now has nothing to silence, and would hide the next.
      const silence = quiet && providerView(machine, provider).attention.includes(trouble);
      const others = store()
        .quiet(machine.instanceId, provider)
        .filter((each) => each !== trouble);
      store().setQuiet(machine.instanceId, provider, silence ? [...others, trouble] : others);
      tell();
      return viewOf(machine);
    },

    threadsBlocked,
    forgetQuiet,

    connected(machineId) {
      const machine = machines().find((m) => m.id === machineId);
      if (machine) reconcile(machine, { retry: true });
    },

    changed(machineId) {
      for (const machine of machines()) if (!machineId || machine.id === machineId) reconcile(machine);
    },

    async idle() {
      while (running().jobs.size > 0)
        await Promise.all([...running().jobs.values()].map((job) => job.done.catch(() => {})));
    },

    stop() {
      stopped = true;
      running().tell.delete(tell);
    },
  };
}
