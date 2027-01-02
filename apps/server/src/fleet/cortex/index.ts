import type { WebSocket } from "ws";
import {
  repositoryUrl,
  ApiErrorBody,
  ConnectMachineT3Result,
  FLEET_T3_CONNECT_PATH,
  type ConnectMachineT3Input,
  type ConnectMachineT3Response,
  BRAND,
  MACHINE_PROTOCOL_VERSION,
  FLEET_DESCRIPTOR_PATH,
  FLEET_FOLDER_REMOTES_PATH,
  FLEET_SESSION_PATH,
  FLEET_STATUS_PATH,
  FLEET_STORES_PATH,
  FLEET_UPDATE_PATH,
  MachineFolderRemotes,
  type MachineFolderRemotesRequest,
  MachineStatus,
  type MachineT3Status,
  MachineUpdateState,
  compareReleaseVersions,
  runnerInstallCommand,
  countAgents,
  machineProtocolCompatible,
  machineWait,
  type MachineLoad,
  FIRST_STORE,
  overloadOf,
  READING_STALE_AFTER_MS,
  splitBoardPath,
  serverReleaseBaseUrl,
  type Device,
  type Machine,
  type MachineCapability,
  type MachineCheckout,
  type MachineDescriptor,
  type MachineRoute,
  type FleetResponse,
  type JoinAddress,
  type MachineWait,
  type Project,
  type ProviderId,
  type UpdateMachineInput,
  type UpdateMachineRequest,
  type TaskTarget,
  FLEET_LOG_PATH,
  MachineLog,
  type WaitMachine,
} from "@repo/contracts";
import type { EventBus } from "../../bus.ts";
import { socketDevices } from "../../services/machines/fleet.ts";
import type { MachineRecord } from "../../db/repos/fleet.ts";
import { AppError } from "../../errors.ts";
import type { Services } from "../../services/types.ts";
import type { FleetClient, MachineTarget } from "./fleetClient.ts";
import { FleetClientError } from "../shared/addresses.ts";
import { track } from "../../integrations/loopMonitor.ts";
import { logInfo, messageOf, type Logger } from "../../integrations/util.ts";
import { failedBeforeReady } from "../../releaseInstall.ts";
import type { MachineConnections } from "./connections.ts";
import { createBoardAgents, type BoardAgents } from "./agentsAtWork.ts";
import { createMachineLink, type LinkProbe, type LinkState, type MachineLink } from "./link.ts";
import { providersInUse } from "./providersInUse.ts";
import type { OpenRoute } from "./tunnel.ts";

// The machines a board is connected to, live (docs/features/fleet.md#connecting-a-machine): the connections they open,
// one link per machine, what each last said of itself, and keeping it on this board's version. What is remembered
// across restarts is services/fleet.

export interface FleetDeps {
  services: () => Services;
  bus: EventBus;
  client: FleetClient;
  open: OpenRoute;
  /** The connections machines opened to this board (ADR 0027). */
  connections: MachineConnections;
  /** False when they are the server's, shared by its boards (ADR 0038): stopping this board leaves them open. */
  ownsConnections?: boolean;
  /** Where release files are, instead of GitHub: lets a board run from source install and update a machine. */
  releaseUrl: string | null;
  /** Where a machine that opens the connection itself reaches this board. */
  joinAddress: () => JoinAddress;
  cortexOn: () => FleetResponse["cortexOn"];
  /**
   * After each pass of a machine's link that finds it connected: as it comes up, and on every check after (about every
   * 30 seconds), so what was given up on while it seemed up is looked at again too.
   */
  onConnected?: (id: string) => void;
  /** The machine was heard from, over any route: its heartbeat, an answer, a check of its link (contact.ts). */
  onHeard?: (id: string) => void;
  /** This board's clock, for how old a machine's reading is. */
  now?: () => number;
  /**
   * What goes in front of this board's calls to the machine (ADR 0038): nothing for the board it knows the server by, which
   * has the store it always had there, and `/b/<board id>` for every other. Nothing for a board alone on its server.
   */
  addressOn?: (machine: MachineRecord) => string;
  /** The server's other boards, which share its machines (ADR 0038); none in a test of one board. */
  boards?: {
    /** Replaces the machine on this board with `run`, and has the server's other boards follow (SharedMachines). */
    replace<T>(oldId: string, freshId: string, actor: string, run: () => T): T;
    /** What each of the other boards has on each machine, by its id. Reads the list of boards: ask once for them all. */
    agents(): Array<ReadonlyMap<string, BoardAgents>>;
    /** This board's agents on a machine changed: the others show them too. `headlessOn`: where a headless one did. */
    agentsChanged(headlessOn: readonly string[]): void;
  };
  /**
   * A machine's credential was revoked here (removed, joined again, replaced): what its trust approved is withdrawn on
   * every board (ADR 0046). Without it, on this board's own tasks.
   */
  revoked?: (deviceId: string) => void;
  log?: Logger;
}

export interface FleetIntegration {
  list(): FleetResponse;
  /** One of the list's machines, without making the others; null for one the board doesn't have. */
  machine(id: string): Machine | null;
  /** Whether the machine is connected and works for this board. What to ask of one, over `list` and `machine`. */
  isConnected(id: string): boolean;
  /** The machine's own T3 Code as it last said, without making the machine; null while that isn't known. */
  t3Of(id: string): MachineT3Status | null;
  /** Takes over a WebSocket a machine opened with the credential of `device`, which the guard has checked. */
  acceptConnection(device: ConnectingDevice, socket: WebSocket): void;
  /** Throws the sentence to refuse a machine with that connects with a credential that isn't for it. */
  admit(device: ConnectingDevice, descriptor: MachineDescriptor): void;
  /** A machine's connection is in place: adds the machine, or gives the one it is its new way in, and uses it. */
  joined(device: ConnectingDevice, descriptor: MachineDescriptor): void;
  /** The machine connected with the credential of `deviceId` said it is online and ready, and how busy it is. */
  heartbeat(deviceId: string, load?: MachineLoad | null): void;
  /**
   * The machine's last load reading (ADR 0039) and how long ago this board received it: by this board's clock, so two
   * machines' clocks are never compared. Null when it has sent none since the board started.
   */
  reading(id: string): { reading: MachineLoad; ageMs: number } | null;
  /** Ends the connection a credential just revoked had opened, rather than at its next use. */
  credentialRevoked(deviceId: string): void;
  update(id: string, input: UpdateMachineInput): Machine;
  /** Tells the runner to stop connecting, when it is connected, and forgets the machine. The runner stays installed there. */
  remove(id: string): Promise<void>;
  /**
   * Puts the install of `fresh`, a machine that joined as another, in the place of the machine `id`, whose old install is
   * gone (fleet.md#replacing-a-machine). Throws CONFLICT, with what to do, when it can't.
   */
  replace(id: string, fresh: { id: string; instanceId: string }, actor: string): Machine;
  /** Why the machine `freshId` can't take the place of `id` now, as `replace` would refuse it; null when it can. */
  replaceRefusal(id: string, freshId: string): string | null;
  /** Tries every route now, whatever their waits. */
  check(id: string): Promise<Machine>;
  /** Checks again now what the machine is ready for: reads its status again. */
  checkReadiness(id: string): Promise<Machine>;
  /** Why the machine can't be asked to update to this board's version; null when it can. */
  updateRefusal(id: string): string | null;
  /** Asks the machine to update to this board's version; `now` doesn't wait for its runs. Throws `updateRefusal`. */
  requestUpdate(id: string, now: boolean): Promise<Machine>;
  /**
   * Connects the machine's own T3 Code with a pairing link or token made there, then reads its status again. The
   * value is passed on and kept nowhere here.
   */
  connectT3(id: string, value: string): Promise<ConnectMachineT3Response>;
  /** The latest lines of the machine's own log. CONFLICT for one that isn't connected, or too old to say. */
  log(id: string, asked: { lines: number; search?: string }): Promise<string[]>;
  /**
   * A request to a connected machine's API, over the route in use. Throws CONFLICT unless the machine is connected:
   * nothing is exchanged with one that is unreachable, revoked or on another protocol version.
   */
  request(
    id: string,
    path: string,
    init?: RequestInit,
    /** `beforeWrite`: see MachineRequestOptions; what it throws is thrown as it was, never as the machine unreachable. */
    options?: { timeoutMs?: number; beforeWrite?: () => void },
  ): Promise<Response>;
  /**
   * Whether the machine said it can do `capability`, when it last answered. Null while that isn't known (not reached
   * since the board started), so a caller can leave the machine itself to refuse.
   */
  can(id: string, capability: MachineCapability): boolean | null;
  /**
   * Each project's checkout as the machine reported it with its last status (ADR 0019): kept in memory only, so it is
   * in no backup. Null when not known: not reached since the board started, or a runner without `checkouts`.
   */
  checkouts(id: string): MachineCheckout[] | null;
  /**
   * The machine's own Share session history switch, as its last status said (only its owner sets it, on the machine).
   * Null when not known: not reached since the board started.
   */
  machineSharesSessions(id: string): boolean | null;
  /**
   * Why the machine can't start a task of `project` now, from what it last said (contracts' machineWait); null when
   * it can. `providers`: the ones the work runs with, of which one must work there; the board's in use when absent.
   * `target`: the task's target branch (`taskTarget`), which a machine from before them wouldn't start from.
   * Throws NOT_FOUND.
   */
  waitFor(
    id: string,
    project: Pick<Project, "id" | "title" | "repository" | "onMachine"> | null,
    providers?: readonly ProviderId[],
    target?: TaskTarget | null,
  ): MachineWait | null;
  /**
   * Whether the machine is a board's own runner (ADR 0017), which keeps cloning projects by itself: it is part of that
   * install and chooses no folders. A Cortex's runner is part of its install too, but has folders the user chose.
   */
  clonesProjects(id: string): boolean;
  /** Reads the machine's status again now, so what it reports follows a change just made there. Never throws. */
  refresh(id: string): Promise<void>;
  /**
   * Agents started or ended: the server's other boards show it too, and every board asks the machines in `headlessOn`
   * for their status now, where a headless one did.
   */
  agentsChanged(headlessOn: readonly string[]): void;
  /**
   * Whether the machine's link is still making its first try of its routes (a board just booted, a machine just
   * added), so a request fails only because the board hasn't got that far yet. False once every route has been tried,
   * whatever came of it.
   */
  comingUp(id: string): boolean;
  /**
   * Sandbox only (`/api/demo`): lays what a machine reports over what it last said, so the card's states can be shown
   * without a machine in each. Null clears it.
   */
  demoReport(id: string, report: DemoMachineReport | null): Machine;
  /** What this board alone has at work on each machine, for the server's other boards to count (`agentsAtWork`). */
  agents(): ReadonlyMap<string, BoardAgents>;
  /**
   * Another board here changed the server's machine `id`, or it connected there (ADR 0038): its link starts again
   * when its routes or name changed, else checks them now, and the page is told.
   */
  machinesChanged(id: string): void;
  /**
   * Another board here removed the server's machine `id`: this board lets go of it as `remove` does, without telling
   * the machine, which that board did.
   */
  dropHere(id: string): void;
  /**
   * Tells the machine the server deleted a board, so that it removes its store of it. Nothing for a machine from
   * before stores, which has none. `unreachable` when it can't be told now, so it keeps the store; throws CONFLICT, with
   * why, when it refuses.
   */
  dropStore(id: string, boardId: string): Promise<"dropped" | "unreachable">;
  start(): void;
  stop(): void;
}

/** Whose credential a machine connects with. Its name is what the owner calls the machine. */
export type ConnectingDevice = Pick<Device, "id" | "name">;

/** What `/api/demo` may stand in for: what a machine reports. */
export type DemoMachineReport = Partial<Pick<Machine, "logins" | "pushes" | "t3" | "os" | "readiness" | "fixes">>;

interface Live {
  link: MachineLink;
  /** The routes and name the link was made with, to tell whether a change needs a new one. */
  shape: string;
  status: MachineStatus | null;
  /** The update last asked for, as the runner answered: all that is known of it while the protocols differ. */
  update: MachineUpdateState | null;
  /** When it was last asked to update, by `clock`; null when it wasn't since the board started. */
  updateAskedAt: number | null;
  /** What the runner said it can do when it last answered; null until it has. */
  capabilities: readonly string[] | null;
  /** Whether it said it updates with the app it is part of, when it last answered. */
  updatesWithApp: boolean;
}

/** The calls that are about the machine and not a board's store on it: who it is, its connection, its update, its T3 Code. */
const MACHINE_WIDE_PATHS: ReadonlySet<string> = new Set([
  FLEET_DESCRIPTOR_PATH,
  FLEET_SESSION_PATH,
  FLEET_UPDATE_PATH,
  FLEET_T3_CONNECT_PATH,
]);
/** The same for what is under these. */
const MACHINE_WIDE_UNDER: readonly string[] = [FLEET_STORES_PATH];

/** How long after an update that came before its release was ready (`failedBeforeReady`) the machine is asked again. */
const UPDATE_AGAIN_MS = 10 * 60_000;

/** A client error as the API reports it: a state the user can change is a CONFLICT, a bad input a VALIDATION. */
function asAppError(error: unknown): unknown {
  if (!(error instanceof FleetClientError)) return error;
  const input = error.reason === "insecure-address" || error.reason === "rejected" || error.reason === "not-a-runner";
  return new AppError(input ? "VALIDATION" : "CONFLICT", error.message);
}

export function createFleetIntegration(deps: FleetDeps): FleetIntegration {
  const log = deps.log ?? console;
  const live = new Map<string, Live>();
  const clock = deps.now ?? Date.now;
  /** Each machine's last load reading, when this board received it: in memory only, like its status. */
  const readings = new Map<string, { reading: MachineLoad; at: number }>();
  const demoReports = new Map<string, DemoMachineReport>();
  let started = false;
  /** Stopped for good: nothing connects to a machine again until it is started again. */
  let ended = false;
  // A board run from source has version 0.0.0, which no release carries.
  const releaseAvailable =
    deps.releaseUrl !== null || (BRAND.version !== "0.0.0" && serverReleaseBaseUrl("0") !== null);

  const fleet = () => deps.services().fleet;
  /** The path of a call for this board's store on the machine. What is the machine's is never a board's. */
  const addressed = (machine: MachineRecord, path: string): string => {
    const bare = path.split("?")[0]!;
    if (MACHINE_WIDE_PATHS.has(bare) || MACHINE_WIDE_UNDER.some((under) => bare.startsWith(`${under}/`))) return path;
    const why = notForThisBoard(machine);
    if (why) throw new AppError("CONFLICT", why);
    return `${deps.addressOn?.(machine) ?? ""}${path}`;
  };
  /**
   * Why the machine can't work for this board, which it reaches under the board's own address: it runs a version from
   * before a machine had a store for each board, and works for the board it was paired with only. Null when it can,
   * or isn't known yet.
   */
  const notForThisBoard = (machine: MachineRecord): string | null => {
    if (!deps.addressOn?.(machine)) return null;
    const capabilities = live.get(machine.id)?.capabilities;
    return capabilities && !capabilities.includes("boards")
      ? `${machine.name} runs a version that works for one board only, the one it was paired with. Update it to work for this board too.`
      : null;
  };
  const changed = () => deps.bus.publish({ type: "fleet.changed" });
  /** What an automation can go by of each machine, as it was when the machine last answered. */
  const toldOf = new Map<string, string>();
  /**
   * After a machine answered, every half minute. Only told when there is something new but when it was last heard from:
   * each telling has every open page read the machines again, and there may be a hundred of them. All that is shown of
   * it counts, so what changed with no event of its own (its trust, set on another board) is told here at the latest.
   * What a pick goes by of its load is something new too, but not the load itself, which is another one each time.
   */
  const heardFrom = (entry: Live, record: MachineRecord) => {
    const last = readings.get(record.id);
    // An old reading holds nothing back, as in contracts' pickMachine.
    const fresh = last && clock() - last.at <= READING_STALE_AFTER_MS ? last.reading : null;
    const now = JSON.stringify([
      { ...compose(record), lastSeenAt: null },
      entry.status,
      entry.capabilities,
      fresh && [fresh.freeSlots, overloadOf(fresh)],
    ]);
    if (toldOf.get(record.id) === now) return;
    toldOf.set(record.id, now);
    changed();
  };
  const targetOf = (machine: MachineRecord, url: string): MachineTarget => ({ instanceId: machine.instanceId, url });

  /** Runs the machine itself says are going count too: the board may not have heard of one yet. */
  const replaceRefusal = (old: MachineRecord, fresh: MachineRecord): string | null =>
    deps.services().replacements.refusal(old, fresh) ??
    ((live.get(fresh.id)?.status?.runsInFlight ?? 0) > 0
      ? `${fresh.name} has a run going. Wait until it has finished.`
      : null);
  const replacesOf = (record: MachineRecord): Machine["replaces"] => {
    const old = deps.services().replacements.candidate(record);
    return old && { id: old.id, name: old.name, refusal: replaceRefusal(old, record) };
  };

  const boardAgents = createBoardAgents({
    services: deps.services,
    bus: deps.bus,
    changed(machines) {
      changed();
      agentsChanged(machines.flatMap(({ id, runs }) => (runs ? [id] : [])));
    },
  });
  // How many headless agents a machine has is its own word, read every half minute, and each board keeps its own copy:
  // every board asks now that one started or ended.
  const refresh = async (id: string): Promise<void> => {
    await live
      .get(id)
      ?.link.check()
      .catch(() => {});
  };
  function agentsChanged(headlessOn: readonly string[]): void {
    deps.boards?.agentsChanged(headlessOn);
    for (const id of headlessOn) void refresh(id);
  }
  /** What every board has at work, read once for however many machines are shown. */
  type AllAgents = ReadonlyArray<ReadonlyMap<string, BoardAgents>>;
  const allAgents = (): AllAgents => [boardAgents.all(), ...(deps.boards?.agents() ?? [])];
  const agentsAtWork = (record: MachineRecord, status: MachineStatus | null, all: AllAgents): number | null => {
    if (!status) return null;
    const boards = all.flatMap((board) => board.get(record.id) ?? []);
    return countAgents(
      {
        tasks: boards.flatMap((b) => b.tasks),
        runs: boards.flatMap((b) => b.runs),
        headless: status.agentsInFlight ?? status.runsInFlight,
        machine: record.instanceId,
      },
      clock(),
    );
  };

  /** Connected, but not for this board, which needs a version that keeps a store for each: why, for the user. */
  const tooOldFor = (record: MachineRecord, connection: LinkState["connection"]): string | null =>
    connection === "connected" ? notForThisBoard(record) : null;
  const connectionOf = (record: MachineRecord): Machine["connection"] => {
    const connection = live.get(record.id)?.link.state().connection ?? "connecting";
    return tooOldFor(record, connection) ? "needs-update" : connection;
  };
  /** What decides whether it can take a task now (machineWait), which is asked of every machine for every task. */
  const waitPart = (record: MachineRecord) => {
    const entry = live.get(record.id);
    return {
      id: record.id,
      name: record.name,
      connection: connectionOf(record),
      logins: record.logins,
      t3: entry?.status?.t3 ?? null,
      readiness: entry?.status?.readiness ?? null,
      runsSail: entry?.capabilities?.includes("sail") ?? null,
      knowsTargetBranches: entry?.capabilities?.includes("targetBranch") ?? null,
      // A project it never had isn't in its report, and isn't set up there either. A board's own runner clones instead.
      projectsSetUp: clonesProjects(entry)
        ? null
        : (entry?.status?.checkouts?.filter((c) => c.state === "ready").map((c) => c.projectId) ?? null),
      takesWork: fleet().takesWork(record.id),
      heldForUpdate: fleet().heldForUpdate(record.id),
    } satisfies WaitMachine;
  };

  const compose = (record: MachineRecord, agents: AllAgents = allAgents()): Machine => {
    const entry = live.get(record.id);
    const trust = deps.services().machineTrust.of(record);
    const state: LinkState = entry?.link.state() ?? {
      connection: "connecting",
      error: null,
      activeRoute: null,
      routeStates: record.routes.map(() => ({ status: "standby", error: null, retryAt: null })),
    };
    const update = entry?.status?.update ?? entry?.update ?? null;
    const order = record.version === null ? null : compareReleaseVersions(record.version, BRAND.version);
    return {
      ...waitPart(record),
      plansSeveralTasks: entry?.capabilities?.includes("planningSessions") ?? null,
      instanceId: record.instanceId,
      prefix: record.prefix,
      prefixFixed: record.prefixFixed,
      routes: record.routes,
      error: tooOldFor(record, state.connection) ?? state.error,
      activeRoute: state.activeRoute,
      routeStates: state.routeStates,
      version: record.version,
      protocolVersion: record.protocolVersion,
      platform: record.platform,
      runsInFlight: entry?.status?.runsInFlight ?? null,
      agentsAtWork: agentsAtWork(record, entry?.status ?? null, agents),
      selfUpdate: entry?.status?.selfUpdate ?? null,
      pushes: entry?.status?.pushes ?? null,
      os: entry?.status?.os ?? null,
      kind: record.kind,
      fixes: entry?.capabilities?.includes("prerequisiteFixes") ? { sudo: entry.status?.sudo ?? null } : null,
      updatesWithApp: entry?.updatesWithApp ?? false,
      clonesProjects: clonesProjects(entry),
      update: update && update.state !== "idle" ? update : null,
      versionState: order === null ? null : order < 0 ? "older" : order > 0 ? "newer" : "same",
      note: record.note,
      color: fleet().color(record.id),
      timeZone: record.timeZone,
      lastSeenAt: record.lastSeenAt,
      createdAt: record.createdAt,
      replaces: replacesOf(record),
      shareSessions: fleet().sharesSessions(record.id),
      // The machine's own switch, as it last reported it: only its owner sets it, so nothing here writes it.
      machineSharesSessions: entry?.status?.sharesSessions ?? null,
      trust: trust.level,
      passesOnYes: deps.services().machineTrust.passesOnYes(record),
      thisComputer: trust.thisComputer,
      ...demoReports.get(record.id),
    };
  };

  /** Who answers at `url`, for `machine`'s link. Read afresh each time: its version is what an update changes. */
  async function probe(machine: MachineRecord, url: string): Promise<LinkProbe> {
    const descriptor = await deps.client.describe(url);
    if (descriptor.instanceId !== machine.instanceId) {
      throw new FleetClientError("wrong-machine", `${descriptor.name} answers there, not ${machine.name}`);
    }
    if (!machineProtocolCompatible(MACHINE_PROTOCOL_VERSION, descriptor.protocolVersion)) {
      return { state: "needs-update", descriptor };
    }
    try {
      await deps.client.session(targetOf(machine, url));
    } catch (error) {
      if (!(error instanceof FleetClientError) || error.reason !== "revoked") throw error;
      return { state: "revoked", descriptor };
    }
    return { state: "connected", descriptor };
  }

  function updateRefusal(id: string): string | null {
    const { machine, entry } = entryOf(id);
    if (!releaseAvailable) return `Version ${BRAND.version} of this board has no release to update a machine to.`;
    // Migrations only go forward: old code on a database a newer version has migrated may not even start.
    if (machine.version !== null && compareReleaseVersions(machine.version, BRAND.version) > 0) {
      return `${machine.name} runs ${machine.version}, newer than this board (${BRAND.version}). Update the board; a machine is never moved back a version.`;
    }
    if (entry.updatesWithApp) {
      return `${machine.name} runs tasks inside ${BRAND.name} there, which updates itself: update ${BRAND.name} on ${machine.name}.`;
    }
    return null;
  }

  async function sendUpdate(machine: MachineRecord, url: string, now: boolean): Promise<MachineUpdateState> {
    const body: UpdateMachineRequest = { version: BRAND.version, now };
    let state: MachineUpdateState;
    try {
      // The one request sent whatever the protocol versions: it is how a mismatch ends.
      const res = await deps.client.request(
        targetOf(machine, url),
        FLEET_UPDATE_PATH,
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
        { anyProtocol: true },
      );
      const json: unknown = await res.json().catch(() => null);
      const parsed = res.ok ? MachineUpdateState.safeParse(json) : null;
      if (parsed?.success) state = parsed.data;
      else {
        const message = (json as { error?: { message?: unknown } } | null)?.error?.message;
        state = {
          state: "failed",
          targetVersion: BRAND.version,
          error: typeof message === "string" ? message : `The machine answered ${res.status}`,
        };
      }
    } catch (error) {
      state = { state: "failed", targetVersion: BRAND.version, error: messageOf(error) };
    }
    logInfo(
      log,
      "fleet",
      `asked ${machine.name} to update to ${BRAND.version}${now ? " now" : ""}: ${state.state}${state.error ? ` (${state.error})` : ""}`,
    );
    const entry = live.get(machine.id);
    if (entry) {
      entry.update = state;
      entry.updateAskedAt = clock();
      // A connected runner's status is what is shown, and it was read before this answer.
      if (entry.status) entry.status = { ...entry.status, update: state };
    }
    return state;
  }

  /**
   * Asks the machine which of this board's folder projects there have a repository by now, those it never ran anything
   * for too: it has no record of them, so its status can't say.
   */
  async function noticeRemotes(machine: MachineRecord, url: string): Promise<void> {
    try {
      const { projects } = deps.services();
      const folders = projects
        .list()
        .flatMap((p) => (!p.repository && p.onMachine?.machineId === machine.id ? [p.onMachine.folder] : []));
      if (folders.length === 0) return;
      const res = await deps.client.request(targetOf(machine, url), addressed(machine, FLEET_FOLDER_REMOTES_PATH), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ folders } satisfies MachineFolderRemotesRequest),
      });
      if (!res.ok) throw new Error(`it answered ${res.status}`);
      for (const { folder, repository } of MachineFolderRemotes.parse(await res.json()).remotes) {
        projects.noticeRemote(machine.id, folder, repository === null ? null : repositoryUrl(repository));
      }
    } catch (error) {
      log.warn(`[fleet] ${machine.name}: couldn't read its folders' repositories: ${messageOf(error)}`);
    }
  }

  /** After each pass in which the machine answered: keep what it says, and ask it to update when it is behind. */
  async function reached(id: string, found: LinkProbe, url: string): Promise<void> {
    const entry = live.get(id);
    const machine = fleet().find(id);
    if (!entry || !machine) return;
    deps.onHeard?.(id);
    const { descriptor } = found;
    entry.capabilities = descriptor.capabilities;
    entry.updatesWithApp = descriptor.updatesWithApp;
    let status: MachineStatus | null = null;
    if (found.state === "connected" && descriptor.capabilities.includes("status") && !notForThisBoard(machine)) {
      try {
        const res = await deps.client.request(targetOf(machine, url), addressed(machine, FLEET_STATUS_PATH));
        status = res.ok ? (MachineStatus.safeParse(await res.json().catch(() => null)).data ?? null) : null;
      } catch (error) {
        log.warn(`[fleet] ${machine.name}: couldn't read its status: ${messageOf(error)}`);
      }
    }
    entry.status = status;
    if (status) entry.update = null;
    // Kept on the board too, so its folders still show and count while it can't be reached (project_folders).
    if (status?.checkouts && !clonesProjects(entry)) {
      try {
        deps.services().projectFolders.report(id, status.checkouts);
      } catch (error) {
        log.warn(`[fleet] ${machine.name}: couldn't keep its projects' folders: ${messageOf(error)}`);
      }
    }
    if (found.state === "connected") {
      try {
        deps.onConnected?.(id);
      } catch (error) {
        log.warn(`[fleet] ${machine.name}: after reaching it: ${messageOf(error)}`);
      }
    }
    if (machine.version !== descriptor.version) {
      logInfo(
        log,
        "fleet",
        `${machine.name} runs ${descriptor.version}${machine.version ? ` (was ${machine.version})` : ""}`,
      );
    }
    const observed = fleet().observe(id, {
      version: descriptor.version,
      protocolVersion: descriptor.protocolVersion,
      platform: status?.platform ?? null,
      logins: status?.logins ?? null,
      timeZone: status?.timeZone ?? null,
      kind: status?.kind ?? null,
    });

    const behind = compareReleaseVersions(descriptor.version, BRAND.version) < 0;
    const known = status?.update ?? entry.update;
    const asked = known?.targetVersion === BRAND.version && known.state !== "idle";
    const askAgain =
      known?.state === "failed" &&
      failedBeforeReady(known.error) &&
      (entry.updateAskedAt === null || clock() - entry.updateAskedAt >= UPDATE_AGAIN_MS);
    if (
      releaseAvailable &&
      behind &&
      found.state !== "revoked" &&
      descriptor.capabilities.includes("update") &&
      // Part of the app on that machine, which updates it: it is reported as behind, never moved from here.
      !descriptor.updatesWithApp &&
      status?.selfUpdate !== false &&
      // Asked already: a connected runner reports how it goes in its status. One on another protocol is asked
      // again, which is how its answer is read; a failed update waits for the user to retry it,
      // unless the release only wasn't ready.
      (askAgain || !(asked && (found.state === "connected" || known.state === "failed")))
    ) {
      await sendUpdate(machine, url, false);
    }
    if (observed) heardFrom(entry, observed);
    else changed();
    if (status && descriptor.capabilities.includes("folderRemotes")) await noticeRemotes(machine, url);
  }

  /** Closes a machine's link. */
  function closeLink(entry: Live | undefined): void {
    entry?.link.close();
  }

  const shapeOf = (machine: MachineRecord): string => JSON.stringify([machine.routes, machine.name]);

  function startLink(machine: MachineRecord): void {
    // Stopped (the board archived or closing): a round of a machine's log still on its way mustn't connect again.
    if (ended) return;
    closeLink(live.get(machine.id));
    const entry: Live = {
      shape: shapeOf(machine),
      status: null,
      capabilities: live.get(machine.id)?.capabilities ?? null,
      updatesWithApp: live.get(machine.id)?.updatesWithApp ?? false,
      update: live.get(machine.id)?.update ?? null,
      updateAskedAt: live.get(machine.id)?.updateAskedAt ?? null,
      link: createMachineLink({
        routes: machine.routes,
        open: deps.open,
        probe: (url) => probe(machine, url),
        onChange: () => changed(),
        onReached: (found, url) => track("a machine's status", () => reached(machine.id, found, url)),
        name: machine.name,
        log,
      }),
    };
    live.set(machine.id, entry);
  }

  const entryOf = (id: string): { machine: MachineRecord; entry: Live } => {
    const machine = fleet().get(id);
    if (!live.has(id)) startLink(machine);
    const entry = live.get(id);
    if (!entry) throw new AppError("CONFLICT", `This board has stopped, so it doesn't reach ${machine.name} any more.`);
    return { machine, entry };
  };

  const reachableUrl = (machine: MachineRecord, entry: Live): string => {
    const url = entry.link.url();
    if (!url) throw new AppError("CONFLICT", `${machine.name} can't be reached right now.`);
    return url;
  };

  const request: FleetIntegration["request"] = async (id, path, init, options) => {
    const { machine, entry } = entryOf(id);
    const state = entry.link.state();
    if (state.connection !== "connected") {
      throw new AppError("CONFLICT", `${machine.name} isn't connected. ${state.error ?? ""}`.trim());
    }
    try {
      const res = await deps.client.request(
        targetOf(machine, reachableUrl(machine, entry)),
        addressed(machine, path),
        init,
        options,
      );
      deps.onHeard?.(id);
      return res;
    } catch (error) {
      throw asAppError(error);
    }
  };

  // Prefixes are stored in capitals; a caller that didn't come through the API's schema may not have them so.
  const prefixOwner = (prefix: string | undefined): MachineRecord | undefined => {
    const wanted = prefix?.trim().toUpperCase();
    return wanted === undefined
      ? undefined
      : fleet()
          .list()
          .find((m) => m.prefix === wanted);
  };

  /** Records a machine that just joined, or the new routes of one already known, and (re)starts its link. */
  function remember(input: {
    instanceId: string;
    name: string;
    prefix: string | undefined;
    routes: MachineRoute[];
  }): MachineRecord {
    const known = fleet().byInstance(input.instanceId);
    const sameRoute = (a: MachineRoute, b: MachineRoute) => JSON.stringify(a) === JSON.stringify(b);
    const machine = known
      ? // Connected again (a new code): the routes just used go first, and its name and prefix stay.
        fleet().update(known.id, {
          routes: [...input.routes, ...known.routes.filter((r) => !input.routes.some((n) => sameRoute(n, r)))],
        })
      : fleet().add({
          ...input,
          // Taken meanwhile: the machine has joined by now, so it gets a suggested one, not an error.
          prefix: prefixOwner(input.prefix) ? undefined : input.prefix,
        });
    startLink(machine);
    changed();
    return machine;
  }

  const activeDevice = (id: string): boolean => deps.services().devices.active(id);

  function admit(device: ConnectingDevice, descriptor: MachineDescriptor): void {
    const madeFor = deps.services().devices.madeFor(device.id);
    if (madeFor !== null && madeFor !== descriptor.instanceId) {
      throw new Error("This credential was made for another machine. Join with a new code from the board.");
    }
    const owner = fleet().byDevice(device.id);
    if (owner && owner.instanceId !== descriptor.instanceId) {
      throw new Error(`This credential is ${owner.name}'s. Make one for this machine on the board.`);
    }
    const known = fleet().byInstance(descriptor.instanceId);
    if (!known || known.id === owner?.id) return;
    const devices = socketDevices(known.routes);
    // One it got with a join code is for this very install, so it may take the place of the one before (ADR 0031): of
    // one that still works only if the join proved the install has it. Two codes swapped for one install before either
    // connected prove nothing of each other (R7).
    const { joinCodes } = deps.services();
    const working = devices.filter(activeDevice);
    if (madeFor === null ? working.length > 0 : working.some((id) => !joinCodes.mayReplace(device.id, id))) {
      throw new Error(`This machine is ${known.name} on the board, with another credential. Revoke that one first.`);
    }
  }

  /** Revokes a machine's credential and ends the connection it opened. */
  function revokeDevice(deviceId: string, why: string): void {
    if (activeDevice(deviceId)) deps.services().devices.revoke(deviceId);
    deps.connections.drop(deviceId, why);
    trustGone(deviceId);
  }

  /** A revoked credential can't leave approvals behind (ADR 0046), whichever way it was revoked. */
  function trustGone(deviceId: string): void {
    if (deps.revoked) deps.revoked(deviceId);
    else deps.services().approvals.trustWithdrawn(deviceId, "ask", "revoked");
  }

  /**
   * Once a machine is connected with a newer credential, the ones before it have served: those its record had, and any
   * made for it that never got used. One made since is kept, as the machine may be about to connect with it.
   */
  function revokeEarlier(device: ConnectingDevice, instanceId: string, had: readonly string[]): void {
    const made = deps.services().devices.ofInstance(instanceId);
    const before = made.slice(
      0,
      Math.max(
        0,
        made.findIndex((d) => d.id === device.id),
      ),
    );
    for (const id of new Set([...had, ...before.map((d) => d.id)])) {
      if (id !== device.id) revokeDevice(id, "This machine joined again, with a new credential.");
    }
  }

  function joined(device: ConnectingDevice, descriptor: MachineDescriptor): void {
    // Before anything else here, all of which takes a credential that has run out for one that isn't there.
    deps.services().devices.keep(device.id);
    const machine = place(device, descriptor);
    deps.services().joinCodes.joined(device.id, machine);
  }

  /** Gives a machine that connected its place in the Fleet: the one it had, or a new one. */
  function place(device: ConnectingDevice, descriptor: MachineDescriptor): MachineRecord {
    const route: MachineRoute = { kind: "socket", deviceId: device.id };
    const known = fleet().byInstance(descriptor.instanceId);
    if (known && socketDevices(known.routes).includes(device.id)) {
      // Back on the way in it had. Its link may be waiting minutes for its next try.
      void entryOf(known.id).entry.link.check();
      return known;
    }
    if (known) {
      // A new credential takes the last one's place, whether that was revoked or is still good until now.
      const routes = known.routes.filter((r) => r.kind !== "socket");
      const machine = fleet().update(known.id, { routes: [route, ...routes] });
      revokeEarlier(device, descriptor.instanceId, socketDevices(known.routes));
      startLink(machine);
      changed();
      return machine;
    }
    // Asked again here: another machine may have taken the name since the credential was made.
    const name = fleet().freeName(device.name);
    const machine = remember({ instanceId: descriptor.instanceId, name, prefix: undefined, routes: [route] });
    if (name !== device.name) deps.services().devices.rename(device.id, name);
    revokeEarlier(device, descriptor.instanceId, []);
    return machine;
  }

  /** What `remove` does on this board, once the machine is removed and its link closed. */
  function forgetHere(machine: MachineRecord): void {
    const { id } = machine;
    // Its tasks come back to the board: nothing of them was ever kept there.
    for (const hold of deps.services().holds.forMachine(id)) {
      deps.services().holds.unplace(hold.taskId, "user", { forced: true });
    }
    // Nor does anything read an epic's sessions there again.
    deps.services().holds.forgetInstall(machine);
    // And its runs going as the board last heard: nothing will end them now.
    deps.services().sail.endMachineRuns(id, `${machine.name} was removed before this run finished`);
    fleet().remove(id);
    toldOf.delete(id);
    changed();
  }

  /**
   * The reading with the free slots of this board's own store there (ADR 0039): another board's room is no use to this
   * one, whose Sail there may be paused. A machine from before `byBoard` says only the most of them;
   * one without a store of this board yet says nothing for it, so the board's own room decides.
   */
  function ownReading(machine: MachineRecord, load: MachineLoad): MachineLoad {
    const { byBoard, freeSlots: most, ...rest } = load;
    const own = byBoard ? byBoard[splitBoardPath(deps.addressOn?.(machine) ?? "").board ?? FIRST_STORE] : most;
    return own === undefined ? rest : { ...rest, freeSlots: own };
  }

  function heartbeat(deviceId: string, load: MachineLoad | null = null): void {
    const machine = fleet().byDevice(deviceId);
    if (!machine) return;
    if (load) readings.set(machine.id, { reading: ownReading(machine, load), at: clock() });
    fleet().seen(machine.id);
    deps.onHeard?.(machine.id);
  }

  return {
    list() {
      const agents = allAgents();
      return {
        machines: fleet()
          .list()
          .map((machine) => compose(machine, agents)),
        version: BRAND.version,
        installCommand: runnerInstallCommand(BRAND.version, { baseUrl: deps.releaseUrl }),
        releaseUrl: deps.releaseUrl,
        releaseAvailable,
        providersInUse: providersInUse(deps.services()),
        joinAddress: deps.joinAddress(),
        cortexOn: deps.cortexOn(),
      };
    },

    machine(id) {
      const record = fleet().find(id);
      return record && compose(record);
    },
    isConnected(id) {
      const record = fleet().find(id);
      return record !== null && connectionOf(record) === "connected";
    },

    t3Of: (id) => live.get(id)?.status?.t3 ?? null,

    acceptConnection(device, socket) {
      deps.connections.accept(device, socket).catch((error: unknown) => {
        log.warn(`[fleet] the connection of ${device.name} failed: ${messageOf(error)}`);
        socket.terminate();
      });
    },
    admit,
    joined,
    heartbeat,
    credentialRevoked: (deviceId) => deps.connections.drop(deviceId, "Its credential was revoked."),

    update(id, input) {
      const machine = fleet().update(id, input);
      if (!live.has(id)) startLink(machine);
      changed();
      return compose(machine);
    },

    async remove(id) {
      const machine = fleet().get(id);
      const entry = live.get(id);
      const url = entry?.link.url();
      // Told while it is connected; one that isn't is ended by revoking its credential, below.
      if (url) await deps.client.unpair(targetOf(machine, url));
      closeLink(entry);
      live.delete(id);
      // Its tasks come back first, so withdrawing its trust below reaches the ones it held too; its credentials are
      // revoked even if that fails, as the machine is gone from the Fleet by then.
      try {
        forgetHere(machine);
      } finally {
        // Its credential was for this machine only, and would let it join again by itself.
        for (const deviceId of socketDevices(machine.routes)) {
          revokeDevice(deviceId, "The board removed this machine.");
        }
        // One it got with a code and hasn't used yet would too.
        for (const { id: deviceId } of deps.services().devices.ofInstance(machine.instanceId)) {
          revokeDevice(deviceId, "The board removed this machine.");
        }
      }
    },

    dropHere(id) {
      const machine = fleet().find(id);
      if (!machine) return;
      closeLink(live.get(id));
      live.delete(id);
      forgetHere(machine);
    },

    async dropStore(id, boardId) {
      const { machine, entry } = entryOf(id);
      if (entry.capabilities && !entry.capabilities.includes("boards")) return "dropped";
      let res: Response;
      try {
        res = await request(id, `${FLEET_STORES_PATH}/${boardId}`, { method: "DELETE" });
      } catch {
        return "unreachable";
      }
      if (!res.ok) {
        const body = ApiErrorBody.safeParse(await res.json().catch(() => null));
        throw new AppError(
          "CONFLICT",
          `${machine.name} kept its store of the board: ${body.success ? body.data.error.message : res.status}`,
        );
      }
      return "dropped";
    },

    machinesChanged(id) {
      const machine = fleet().find(id);
      if (!machine) return;
      const entry = live.get(id);
      // Also of a board that runs without its pollers, whose links start as they are asked for: the one it has is to where
      // the machine was, and would say its old credential was revoked for good.
      if (entry ? entry.shape !== shapeOf(machine) : started) startLink(machine);
      else void entry?.link.check().catch(() => {});
      changed();
    },

    replace(id, fresh, actor) {
      const old = fleet().get(id);
      const joining = fleet().find(fresh.id);
      const busy = joining && replaceRefusal(old, joining);
      if (busy) throw new AppError("CONFLICT", busy);
      const here = () => deps.services().replacements.replace(id, fresh, actor);
      const { machine, revoked } = deps.boards ? deps.boards.replace(id, fresh.id, actor, here) : here();
      // Done already, by the click before this one.
      if (!joining) return compose(machine);
      for (const deviceId of revoked) {
        deps.connections.drop(deviceId, "Another install has this machine's place.");
        trustGone(deviceId);
      }
      // Nothing of what either said of itself holds for the record as it is now.
      for (const gone of [joining.id, id]) {
        closeLink(live.get(gone));
        live.delete(gone);
      }
      if (!machine.disconnectedAt) deps.onHeard?.(id);
      startLink(machine);
      logInfo(log, "fleet", `${machine.name} was replaced by the install that had joined as ${joining.name}`);
      changed();
      return compose(machine);
    },

    replaceRefusal: (id, freshId) => replaceRefusal(fleet().get(id), fleet().get(freshId)),

    async check(id) {
      const { entry } = entryOf(id);
      await entry.link.check();
      return compose(fleet().get(id));
    },

    async checkReadiness(id) {
      const { entry } = entryOf(id);
      await entry.link.check();
      return compose(fleet().get(id));
    },

    updateRefusal,

    async requestUpdate(id, now) {
      const { machine, entry } = entryOf(id);
      const refused = updateRefusal(id);
      if (refused) throw new AppError("CONFLICT", refused);
      await sendUpdate(machine, reachableUrl(machine, entry), now);
      // Its next answer may say what it said before this, which isn't what the pages show by then.
      toldOf.delete(id);
      changed();
      return compose(fleet().get(id));
    },

    async log(id, { lines, search }) {
      const { machine, entry } = entryOf(id);
      if (entry.capabilities && !entry.capabilities.includes("logs")) {
        throw new AppError("CONFLICT", `${machine.name} runs a version that can't show its log here; update it first`);
      }
      const query = new URLSearchParams({ lines: String(lines), ...(search ? { search } : {}) });
      const res = await request(id, `${FLEET_LOG_PATH}?${query.toString()}`);
      const read = MachineLog.safeParse(await res.json().catch(() => null));
      if (!res.ok || !read.success)
        throw new AppError("CONFLICT", `${machine.name} didn't give its log (${res.status})`);
      return read.data.lines;
    },

    async connectT3(id, value) {
      const { machine, entry } = entryOf(id);
      if (entry.capabilities && !entry.capabilities.includes("t3Connect")) {
        throw new AppError(
          "CONFLICT",
          `${machine.name} runs a version that can't connect its T3 Code from here; update it first`,
        );
      }
      let res: Response;
      try {
        // Long enough for the machine to exchange a pairing link with its T3 Code and check the token.
        res = await request(
          id,
          FLEET_T3_CONNECT_PATH,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ value } satisfies ConnectMachineT3Input),
          },
          { timeoutMs: 30_000 },
        );
      } catch (error) {
        // Never the request itself in a message: it carries the link.
        throw error instanceof AppError ? error : new AppError("CONFLICT", `${machine.name}: ${messageOf(error)}`);
      }
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        const refused = ApiErrorBody.safeParse(body);
        if (refused.success) {
          throw new AppError(refused.data.error.code, `On ${machine.name}: ${refused.data.error.message}`);
        }
        throw new AppError(
          "CONFLICT",
          res.status === 404
            ? `${machine.name} runs a version that can't connect its T3 Code from here; update it first`
            : `${machine.name} answered ${res.status}`,
        );
      }
      const result = ConnectMachineT3Result.safeParse(body);
      // The badge shows the status as the machine reports it now, not after the next half-minute check.
      await entry.link.check();
      return { machine: compose(fleet().get(id)), warning: result.success ? result.data.warning : null };
    },
    demoReport(id, report) {
      if (report) demoReports.set(id, report);
      else demoReports.delete(id);
      changed();
      return compose(fleet().get(id));
    },
    waitFor: (id, project, providers, target) =>
      machineWait(
        { ...waitPart(fleet().get(id)), ...demoReports.get(id) },
        project,
        providers ?? providersInUse(deps.services()),
        target,
      ),
    reading(id) {
      const last = readings.get(id);
      return last ? { reading: last.reading, ageMs: Math.max(0, clock() - last.at) } : null;
    },

    can(id, capability) {
      const machine = fleet().find(id);
      if (machine && notForThisBoard(machine)) return false;
      return live.get(id)?.capabilities?.includes(capability) ?? null;
    },
    // A machine with no link yet gets one with its first request.
    comingUp: (id) => (live.get(id)?.link.state().connection ?? "connecting") === "connecting",

    checkouts: (id) => live.get(id)?.status?.checkouts ?? null,
    machineSharesSessions: (id) => live.get(id)?.status?.sharesSessions ?? null,

    clonesProjects: (id) => clonesProjects(live.get(id)),

    refresh,
    agentsChanged,

    request,

    agents: () => boardAgents.all(),

    start() {
      if (started) return;
      started = true;
      ended = false;
      boardAgents.start();
      for (const machine of fleet().list()) if (!live.has(machine.id)) startLink(machine);
    },

    stop() {
      started = false;
      ended = true;
      boardAgents.stop();
      for (const entry of live.values()) closeLink(entry);
      live.clear();
      if (deps.ownsConnections !== false) deps.connections.close();
    },
  };
}

/**
 * A board's own runner: part of that install (it updates with it) and choosing no folders. A Cortex's runner is part of
 * its install too, but says `checkouts`, as any runner does.
 */
function clonesProjects(
  entry: { updatesWithApp: boolean; capabilities: readonly string[] | null } | undefined,
): boolean {
  return Boolean(entry?.updatesWithApp && !entry.capabilities?.includes("checkouts"));
}
