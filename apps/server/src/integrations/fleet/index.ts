import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import {
  ApiErrorBody,
  ConnectMachineT3Result,
  FLEET_T3_CONNECT_PATH,
  type ConnectMachineT3Input,
  type ConnectMachineT3Response,
  BRAND,
  MACHINE_INSTALL_STEPS,
  MACHINE_PROTOCOL_VERSION,
  FLEET_DESCRIPTOR_PATH,
  FLEET_PAIR_PATH,
  FLEET_SESSION_PATH,
  FLEET_STATUS_PATH,
  FLEET_STORES_PATH,
  FLEET_UPDATE_PATH,
  FLEET_BOARDS_PATH,
  MachineBoardsReport,
  MachineStatus,
  MachineUpdateState,
  compareReleaseVersions,
  machineProtocolCompatible,
  machineWait,
  runnerInstallCommand,
  type MachineLoad,
  FIRST_STORE,
  splitBoardPath,
  serverReleaseBaseUrl,
  type ConnectMachineInput,
  type ConnectMachineResult,
  type Device,
  type Machine,
  type MachineBoardInput,
  type LocalBoardChange,
  type MachineConnection,
  type MachineLocalBoards,
  type MachineBoardState,
  type SailLimitsOverride,
  type MachineCapability,
  type MachineInstall,
  type MachineCheckout,
  type MachineDescriptor,
  type MachineInstallStepKey,
  type MachineRoute,
  type MachineSshCheck,
  type FleetResponse,
  type JoinAddress,
  type MachineWait,
  type Project,
  type SshMachineRoute,
  type UpdateMachineInput,
  type UpdateMachineRequest,
} from "@repo/contracts";
import type { EventBus } from "../../bus.ts";
import type { MachineRecord } from "../../db/repos/fleet.ts";
import { AppError } from "../../errors.ts";
import type { Services } from "../../services/types.ts";
import { FleetClientError, type FleetClient, type MachineTarget } from "../fleetClient.ts";
import type { FleetSecrets } from "../fleetSecrets.ts";
import { logInfo, messageOf, type Logger } from "../util.ts";
import { remoteSh, sshRouteOf } from "../remoteTerminal.ts";
import { SshInstallError, runSshInstall } from "./bootstrap.ts";
import { connectionDevice, type MachineConnections } from "./connections.ts";
import { createMachineLink, type LinkProbe, type LinkState, type MachineLink } from "./link.ts";
import { providersInUse } from "./providersInUse.ts";
import { spawnSsh as defaultSpawnSsh, sshArgs, sshFailure, type SpawnSsh } from "./ssh.ts";
import type { OpenRoute } from "./tunnel.ts";
import type { LocalBoardsReport } from "../../boards/machines.ts";

// The machines a board is connected to, live (docs/features/fleet.md#connecting-a-machine): installing a
// runner over SSH, pairing, one link per machine, what each last said of itself, and keeping it on this board's
// version. What is remembered across restarts is services/fleet; the tokens are fleetSecrets.

export interface FleetDeps {
  services: () => Services;
  bus: EventBus;
  client: FleetClient;
  secrets: FleetSecrets;
  open: OpenRoute;
  /** The connections machines opened to this board (ADR 0027). */
  connections: MachineConnections;
  /** False when they are the server's, shared by its boards (ADR 0038): stopping this board leaves them open. */
  ownsConnections?: boolean;
  spawnSsh?: SpawnSsh;
  /**
   * Check each connected machine's ssh login every few minutes by itself. Off where background work is (tests, the
   * sandbox): the card and the hand-off menu still ask for one when they open.
   */
  backgroundSshChecks?: boolean;
  /** Where release files are, instead of GitHub: lets a board run from source install and update a machine. */
  releaseUrl: string | null;
  /** Where a machine that opens the connection itself reaches this board. */
  joinAddress: () => JoinAddress;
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
  /**
   * Where the boards on each machine's own computer are kept as it last reported them: the server's, so every board
   * shows them (ADR 0038). Kept in memory without.
   */
  localBoards?: {
    get(machineId: string): { report: LocalBoardsReport; at: string } | null;
    set(machineId: string, report: LocalBoardsReport, at: string): void;
  };
  /** Which boards of the server a machine works for (ADR 0038); none on a server with one board. */
  boards?: {
    worksHere(machineId: string): boolean;
    list(machineId: string): MachineBoardState[] | null;
    set(machineId: string, boardId: string, on: boolean): void;
    setLimits(machineId: string, boardId: string, limits: SailLimitsOverride | null): void;
    /** Replaces the machine on this board with `run`, and has the server's other boards follow (SharedMachines). */
    replace<T>(oldId: string, freshId: string, actor: string, run: () => T): T;
  };
  log?: Logger;
}

export interface FleetIntegration {
  list(): FleetResponse;
  /** Connects a machine: by a pairing code, at once; over SSH, as an install to watch in `list().installs`. */
  connect(input: ConnectMachineInput): Promise<ConnectMachineResult>;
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
  /** Forgets an install that has ended. One still running is left alone. */
  dismissInstall(id: string): void;
  update(id: string, input: UpdateMachineInput): Machine;
  /** Unpairs (telling the runner when it can be reached) and forgets the machine. The runner stays installed there. */
  remove(id: string): Promise<void>;
  /**
   * Puts the install of `fresh`, a machine that joined as another, in the place of the machine `id`, whose old install is
   * gone (fleet.md#replacing-a-machine). Throws CONFLICT, with what to do, when it can't.
   */
  replace(id: string, fresh: { id: string; instanceId: string }, actor: string): Machine;
  /** Tries every route now, whatever their waits. */
  check(id: string): Promise<Machine>;
  /**
   * Checks again now what the machine is ready for: the ssh login sessions there need, and its status. A check made in
   * the last few seconds is reused, so opening the card and a menu together asks once.
   */
  checkReadiness(id: string): Promise<Machine>;
  /** Pairs again with a machine that dropped this board, by a new code from it. */
  repair(id: string, code: string): Promise<Machine>;
  /** Asks the machine to update to this board's version; `now` doesn't wait for its runs. */
  requestUpdate(id: string, now: boolean): Promise<Machine>;
  /**
   * Connects the machine's own T3 Code with a pairing link or token made there, then reads its status again. The
   * value is passed on and kept nowhere here.
   */
  connectT3(id: string, value: string): Promise<ConnectMachineT3Response>;
  /**
   * A request to a connected machine's API, over the route in use. Throws CONFLICT unless the machine is connected:
   * nothing is exchanged with one that is unreachable, unpaired or on another protocol version.
   */
  request(id: string, path: string, init?: RequestInit, options?: { timeoutMs?: number }): Promise<Response>;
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
   * Why the machine can't start a task of `project` now, from what it last said (contracts' machineWait); null when
   * it can. Throws NOT_FOUND.
   */
  waitFor(id: string, project: Pick<Project, "id" | "title" | "repository" | "onMachine"> | null): MachineWait | null;
  /**
   * Whether the machine is a board's own runner (ADR 0017), which keeps cloning projects by itself: it is part of that
   * install and chooses no folders. A Cortex's runner is part of its install too, but has folders the user chose.
   */
  clonesProjects(id: string): boolean;
  /** Reads the machine's status again now, so what it reports follows a change just made there. Never throws. */
  refresh(id: string): Promise<void>;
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
   * Switches the machine on or off for a board of the server. Off, it takes no new work from that board and finishes
   * what it holds for it, which comes back as usual. Throws NOT_FOUND, and CONFLICT on a server with one board.
   */
  setForBoard(id: string, boardId: string, input: MachineBoardInput): Machine;
  /**
   * Tells the machine the server deleted a board, so that it removes its store of it. Nothing for a machine from
   * before stores, which has none. Throws CONFLICT when it can't be reached or refuses, with why.
   */
  dropStore(id: string, boardId: string): Promise<void>;
  /**
   * Has the machine change a board on its own computer (ADR 0038), by that computer's rules, and keeps the boards as
   * they are then. Throws CONFLICT while it isn't connected or can't, and passes on what the machine refuses.
   */
  manageBoards(id: string, change: LocalBoardChange): Promise<Machine>;
  start(): void;
  stop(): void;
}

/** Whose credential a machine connects with. Its name is what the owner calls the machine. */
export type ConnectingDevice = Pick<Device, "id" | "name">;

/** What `/api/demo` may stand in for: what a machine reports, and the board's own ssh check. */
export type DemoMachineReport = Partial<
  Pick<Machine, "logins" | "pushes" | "t3" | "os" | "readiness" | "ssh" | "fixes">
>;

interface Live {
  link: MachineLink;
  /** The routes and name the link was made with, to tell whether a change needs a new one. */
  shape: string;
  status: MachineStatus | null;
  /** The update last asked for, as the runner answered: all that is known of it while the protocols differ. */
  update: MachineUpdateState | null;
  /** What the runner said it can do when it last answered; null until it has. */
  capabilities: readonly string[] | null;
  /** When it was last asked for the boards on its computer, as a timestamp; 0 before. */
  boardsAskedAt: number;
  /** Whether it said it updates with the app it is part of, when it last answered. */
  updatesWithApp: boolean;
  /** Whether the board can log in over ssh for a session there, as last checked; null before the first check. */
  ssh: MachineSshCheck | null;
  /** The ssh check going on now, which a second asker waits for. */
  sshRunning: Promise<void> | null;
  /** Ends that check's ssh when the link closes. */
  sshAbort: AbortController | null;
}

/** The calls that are about the machine and not a board's store on it: who it is, its pairing, its update, its T3 Code. */
const MACHINE_WIDE_PATHS: ReadonlySet<string> = new Set([
  FLEET_DESCRIPTOR_PATH,
  FLEET_PAIR_PATH,
  FLEET_SESSION_PATH,
  FLEET_UPDATE_PATH,
  FLEET_T3_CONNECT_PATH,
  FLEET_BOARDS_PATH,
]);
/** The same for what is under these. */
const MACHINE_WIDE_UNDER: readonly string[] = [FLEET_STORES_PATH, FLEET_BOARDS_PATH];
/** How often a connected machine is asked for the boards on its computer. */
const BOARDS_EVERY_MS = 60_000;

const MAX_INSTALLS = 10;
/** How often the ssh login sessions need is checked while the machine is connected. */
export const SSH_CHECK_EVERY_MS = 5 * 60_000;
/** A check this recent is reused when the card or a menu asks for one. */
const SSH_CHECK_REUSE_MS = 15_000;
const SSH_CHECK_TIMEOUT_MS = 20_000;

/**
 * Whether the board can open an ssh session on the machine's way in for terminals, with no prompt (BatchMode): a
 * login that runs `echo checked` there and nothing else. What fixes a refusal is run on this machine, not that one.
 */
export async function checkSsh(
  spawn: SpawnSsh,
  machine: Pick<MachineRecord, "id" | "name" | "routes">,
  now: () => number = Date.now,
  signal?: AbortSignal,
): Promise<MachineSshCheck> {
  const checkedAt = new Date(now()).toISOString();
  const route = sshRouteOf(machine.routes);
  if (!route) {
    // The card says what to do (add a route there); the launch's own refusal is noSshRoute's.
    return { target: null, state: "none", detail: null, fix: null, checkedAt };
  }
  const target = `${route.target}${route.port ? `:${route.port}` : ""}`;
  const child = spawn([...sshArgs(route), remoteSh("echo checked")]);
  let out = "";
  let err = "";
  child.onStdout((text) => (out += text));
  child.onStderr((text) => (err += text));
  const timer = setTimeout(() => child.kill(), SSH_CHECK_TIMEOUT_MS);
  const stop = () => child.kill();
  signal?.addEventListener("abort", stop, { once: true });
  const exit = await child.exit.finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  });
  if (/^checked$/m.test(out)) return { target, state: "ok", detail: null, fix: null, checkedAt };
  if (exit.error)
    return { target, state: "unknown", detail: sshFailure(route.target, err, exit.error), fix: null, checkedAt };
  const port = route.port ? `-p ${route.port} ` : "";
  const fix = /Permission denied/i.test(err)
    ? { command: `ssh-copy-id ${port}${route.target}`, where: "here" as const }
    : /Host key verification failed/i.test(err) && !/HAS CHANGED/i.test(err)
      ? { command: `ssh ${port}${route.target}`, where: "here" as const }
      : null;
  return {
    target,
    state: "failing",
    detail:
      exit.code === null && !err.trim()
        ? `ssh ${route.target} didn't answer within ${SSH_CHECK_TIMEOUT_MS / 1000}s.`
        : sshFailure(route.target, err),
    fix,
    checkedAt,
  };
}
const LOG_TAIL = 4_000;

/** Why an ssh or direct route to a machine that connects by itself isn't used; shown beside the route. */
const NOT_THE_WAY_IN = "It connects by itself, so this board has no pairing to use here.";

const snapshot = (job: MachineInstall): MachineInstall => ({ ...job, steps: job.steps.map((s) => ({ ...s })) });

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
  const installs: MachineInstall[] = [];
  let started = false;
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

  const compose = (record: MachineRecord): Machine => {
    const entry = live.get(record.id);
    const state: LinkState = entry?.link.state() ?? {
      connection: "connecting",
      error: null,
      activeRoute: null,
      routeStates: record.routes.map(() => ({ status: "standby", error: null, retryAt: null })),
    };
    const update = entry?.status?.update ?? entry?.update ?? null;
    const order = record.version === null ? null : compareReleaseVersions(record.version, BRAND.version);
    // Connected, but not for this board, which needs a version that keeps a store for each.
    const tooOld = state.connection === "connected" ? notForThisBoard(record) : null;
    return {
      id: record.id,
      instanceId: record.instanceId,
      name: record.name,
      prefix: record.prefix,
      prefixFixed: record.prefixFixed,
      routes: record.routes,
      connection: tooOld ? "needs-update" : state.connection,
      error: tooOld ?? state.error,
      activeRoute: state.activeRoute,
      routeStates: state.routeStates,
      version: record.version,
      protocolVersion: record.protocolVersion,
      platform: record.platform,
      logins: record.logins,
      runsInFlight: entry?.status?.runsInFlight ?? null,
      selfUpdate: entry?.status?.selfUpdate ?? null,
      t3: entry?.status?.t3 ?? null,
      pushes: entry?.status?.pushes ?? null,
      os: entry?.status?.os ?? null,
      readiness: entry?.status?.readiness ?? null,
      ssh: entry?.ssh ?? null,
      fixes: entry?.capabilities?.includes("prerequisiteFixes") ? { sudo: entry.status?.sudo ?? null } : null,
      updatesWithApp: entry?.updatesWithApp ?? false,
      clonesProjects: clonesProjects(entry),
      update: update && update.state !== "idle" ? update : null,
      versionState: order === null ? null : order < 0 ? "older" : order > 0 ? "newer" : "same",
      note: record.note,
      runsSail: entry?.capabilities?.includes("sail") ?? null,
      // A project it never had isn't in its report, and isn't set up there either. A board's own runner clones instead.
      projectsSetUp: clonesProjects(entry)
        ? null
        : (entry?.status?.checkouts?.filter((c) => c.state === "ready").map((c) => c.projectId) ?? null),
      timeZone: record.timeZone,
      lastSeenAt: record.lastSeenAt,
      createdAt: record.createdAt,
      replaces: replacesOf(record),
      worksHere: deps.boards?.worksHere(record.id) ?? true,
      boards: deps.boards?.list(record.id) ?? null,
      localBoards: localBoardsOf(record, state.connection, entry),
      ...demoReports.get(record.id),
    };
  };

  const savedBoards = new Map<string, { report: LocalBoardsReport; at: string }>();
  const boardsStore = deps.localBoards ?? {
    get: (machineId: string) => savedBoards.get(machineId) ?? null,
    set: (machineId: string, report: LocalBoardsReport, at: string) => void savedBoards.set(machineId, { report, at }),
  };
  /** The boards on the machine's computer as it last said, and whether they can be changed from here now. */
  function localBoardsOf(
    record: MachineRecord,
    connection: MachineConnection,
    entry: Live | undefined,
  ): MachineLocalBoards | null {
    const saved = boardsStore.get(record.id);
    if (!saved) return null;
    const why =
      connection !== "connected"
        ? `${record.name} isn't connected: its boards are as it last said, and are changed while it is.`
        : !entry?.capabilities?.includes("manageBoards")
          ? `${record.name} runs a version that can't change its boards from here; update it first.`
          : !saved.report.running
            ? `No board server runs on ${record.name} now: open the app there, or switch on its service's local server.`
            : null;
    return { boards: saved.report.boards, at: saved.at, live: why === null, why };
  }
  /** Keeps what the machine answered of its boards; when no server of them runs, the boards it said last. */
  function keepBoards(id: string, answer: MachineBoardsReport): void {
    const before = boardsStore.get(id)?.report.boards ?? [];
    boardsStore.set(id, { boards: answer.boards ?? before, running: answer.boards !== null }, new Date().toISOString());
  }
  /** Asks a connected machine for the boards on its computer, now and then: they change rarely, and by hand. */
  async function askBoards(machine: MachineRecord, entry: Live, url: string): Promise<void> {
    if (!entry.capabilities?.includes("manageBoards")) return;
    const now = Date.now();
    const saved = boardsStore.get(machine.id);
    // Every board of the server reads the same machine: one that asked lately answers for the rest.
    const latest = Math.max(entry.boardsAskedAt, saved ? Date.parse(saved.at) : 0);
    if (now - latest < BOARDS_EVERY_MS) return;
    entry.boardsAskedAt = now;
    try {
      const res = await deps.client.request(targetOf(machine, url), FLEET_BOARDS_PATH);
      const answer = res.ok ? MachineBoardsReport.safeParse(await res.json().catch(() => null)) : null;
      if (answer?.success) keepBoards(machine.id, answer.data);
    } catch (error) {
      log.warn(`[fleet] ${machine.name}: couldn't read its boards: ${messageOf(error)}`);
    }
  }

  /** Who answers at `url`, for `machine`'s link. Read afresh each time: its version is what an update changes. */
  async function probe(machine: MachineRecord, url: string): Promise<LinkProbe> {
    const descriptor = await deps.client.describe(url);
    if (descriptor.instanceId !== machine.instanceId) {
      throw new FleetClientError("wrong-machine", `${descriptor.name} answers there, not ${machine.name}`);
    }
    // A machine that connects by itself was never paired with, so this route isn't one the board can use: it fails, and
    // the link goes on to the connection. Once the credential is revoked, pairing with a code is the way back in.
    const connectsItself = connectionDevice(url) === null && socketDevices(machine.routes).some(activeDevice);
    if (connectsItself && !deps.secrets.get(machine.instanceId)) throw new Error(NOT_THE_WAY_IN);
    if (!machineProtocolCompatible(MACHINE_PROTOCOL_VERSION, descriptor.protocolVersion)) {
      return { state: "needs-update", descriptor };
    }
    try {
      await deps.client.session(targetOf(machine, url));
    } catch (error) {
      const reason = error instanceof FleetClientError ? error.reason : null;
      if (reason !== "revoked" && reason !== "not-paired") throw error;
      if (connectsItself) throw new Error(NOT_THE_WAY_IN, { cause: error });
      return { state: "unpaired", descriptor };
    }
    return { state: "connected", descriptor };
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
      // A connected runner's status is what is shown, and it was read before this answer.
      if (entry.status) entry.status = { ...entry.status, update: state };
    }
    return state;
  }

  /** After each pass in which the machine answered: keep what it says, and ask it to update when it is behind. */
  async function reached(id: string, found: LinkProbe, url: string): Promise<void> {
    const entry = live.get(id);
    const machine = fleet()
      .list()
      .find((m) => m.id === id);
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
    if (found.state === "connected") await askBoards(machine, entry, url);
    if (found.state === "connected") {
      try {
        deps.onConnected?.(id);
      } catch (error) {
        log.warn(`[fleet] ${machine.name}: after reaching it: ${messageOf(error)}`);
      }
    }
    // Sessions there need an ssh login of the board's own; checked in the background, every few minutes.
    const sshAt = entry.ssh?.checkedAt ? Date.parse(entry.ssh.checkedAt) : 0;
    if (deps.backgroundSshChecks && found.state === "connected" && Date.now() - sshAt > SSH_CHECK_EVERY_MS) {
      void refreshSsh(id);
    }
    if (machine.version !== descriptor.version) {
      logInfo(
        log,
        "fleet",
        `${machine.name} runs ${descriptor.version}${machine.version ? ` (was ${machine.version})` : ""}`,
      );
    }
    fleet().observe(id, {
      version: descriptor.version,
      protocolVersion: descriptor.protocolVersion,
      platform: status?.platform ?? null,
      logins: status?.logins ?? null,
      timeZone: status?.timeZone ?? null,
    });

    const behind = compareReleaseVersions(descriptor.version, BRAND.version) < 0;
    const known = status?.update ?? entry.update;
    const asked = known?.targetVersion === BRAND.version && known.state !== "idle";
    if (
      releaseAvailable &&
      behind &&
      found.state !== "unpaired" &&
      descriptor.capabilities.includes("update") &&
      // Part of the app on that machine, which updates it: it is reported as behind, never moved from here.
      !descriptor.updatesWithApp &&
      status?.selfUpdate !== false &&
      // Asked already: a connected runner reports how it goes in its status. One on another protocol is asked
      // again, which is how its answer is read; a failed update waits for the user to retry it.
      !(asked && (found.state === "connected" || known.state === "failed"))
    ) {
      await sendUpdate(machine, url, false);
    }
    changed();
  }

  /** Checks the ssh login again, once at a time, and tells the page. */
  function refreshSsh(id: string): Promise<void> {
    const entry = live.get(id);
    if (!entry) return Promise.resolve();
    if (entry.sshRunning) return entry.sshRunning;
    const machine = fleet().get(id);
    const abort = new AbortController();
    entry.sshAbort = abort;
    const running = (async () => {
      try {
        const ssh = await checkSsh(deps.spawnSsh ?? defaultSpawnSsh, machine, Date.now, abort.signal);
        if (abort.signal.aborted) return;
        // A link restarted meanwhile (its routes changed) checks for itself.
        if (live.get(id) === entry) entry.ssh = ssh;
      } catch (error) {
        log.warn(`[fleet] ${machine.name}: ssh check failed: ${messageOf(error)}`);
      } finally {
        entry.sshRunning = null;
        entry.sshAbort = null;
        if (!abort.signal.aborted) changed();
      }
    })();
    entry.sshRunning = running;
    return running;
  }

  /** Closes a machine's link and ends its ssh check, if one is going. */
  function closeLink(entry: Live | undefined): void {
    entry?.link.close();
    entry?.sshAbort?.abort();
  }

  const shapeOf = (machine: MachineRecord): string => JSON.stringify([machine.routes, machine.name]);

  function startLink(machine: MachineRecord): void {
    closeLink(live.get(machine.id));
    const entry: Live = {
      shape: shapeOf(machine),
      status: null,
      ssh: null,
      sshRunning: null,
      sshAbort: null,
      capabilities: live.get(machine.id)?.capabilities ?? null,
      boardsAskedAt: 0,
      updatesWithApp: live.get(machine.id)?.updatesWithApp ?? false,
      update: live.get(machine.id)?.update ?? null,
      link: createMachineLink({
        routes: machine.routes,
        open: deps.open,
        probe: (url) => probe(machine, url),
        onChange: () => changed(),
        onReached: (found, url) => reached(machine.id, found, url),
        name: machine.name,
        log,
      }),
    };
    live.set(machine.id, entry);
  }

  const entryOf = (id: string): { machine: MachineRecord; entry: Live } => {
    const machine = fleet().get(id);
    if (!live.has(id)) startLink(machine);
    return { machine, entry: live.get(id)! };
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
  const requireFreePrefix = (prefix: string | undefined): void => {
    const owner = prefixOwner(prefix);
    if (owner) throw new AppError("CONFLICT", `The prefix ${owner.prefix} is ${owner.name}'s. Pick another.`);
  };

  /** Records a machine just paired with, or the new routes of one already known, and (re)starts its link. */
  function remember(input: {
    instanceId: string;
    name: string;
    prefix: string | undefined;
    routes: MachineRoute[];
  }): MachineRecord {
    const known = fleet().byInstance(input.instanceId);
    const sameRoute = (a: MachineRoute, b: MachineRoute) =>
      a.kind === "ssh" && b.kind === "ssh"
        ? a.target === b.target
        : a.kind === b.kind && JSON.stringify(a) === JSON.stringify(b);
    let machine: MachineRecord;
    try {
      machine = known
        ? // Connected again (a reinstall, a new code): the routes just used go first, and its name and prefix stay.
          fleet().update(known.id, {
            routes: [...input.routes, ...known.routes.filter((r) => !input.routes.some((n) => sameRoute(n, r)))],
          })
        : fleet().add({
            ...input,
            // Taken while the install ran: the machine is paired by now, so it gets a suggested one, not an error.
            prefix: prefixOwner(input.prefix) ? undefined : input.prefix,
          });
    } catch (error) {
      // Paired but not stored: nothing would show it or could unpair it, so the token is given up.
      if (!known) deps.secrets.remove(input.instanceId);
      throw error;
    }
    startLink(machine);
    changed();
    return machine;
  }

  const socketDevices = (routes: readonly MachineRoute[]): string[] =>
    routes.flatMap((r) => (r.kind === "socket" ? [r.deviceId] : []));
  const activeDevice = (id: string): boolean => deps.services().devices.active(id);

  function admit(device: ConnectingDevice, descriptor: MachineDescriptor): void {
    const madeFor = deps.services().devices.madeFor(device.id);
    if (madeFor !== null && madeFor !== descriptor.instanceId) {
      throw new Error("This credential was made for another machine. Join with a new code from the board.");
    }
    const owner = fleet()
      .list()
      .find((m) => socketDevices(m.routes).includes(device.id));
    if (owner && owner.instanceId !== descriptor.instanceId) {
      throw new Error(`This credential is ${owner.name}'s. Make one for this machine on the board.`);
    }
    const known = fleet().byInstance(descriptor.instanceId);
    if (!known || known.id === owner?.id) return;
    const devices = socketDevices(known.routes);
    // An instance id is public, so a credential alone doesn't make its holder a machine the board already works with.
    if (devices.length === 0) {
      throw new Error(`The board already reaches this machine itself, as ${known.name}. Remove it there first.`);
    }
    // One it got with a join code is for this very install, so it may take the place of the one before (ADR 0031).
    if (madeFor === null && devices.some(activeDevice)) {
      throw new Error(`This machine is ${known.name} on the board, with another credential. Revoke that one first.`);
    }
  }

  /** Revokes a machine's credential and ends the connection it opened. */
  function revokeDevice(deviceId: string, why: string): void {
    if (activeDevice(deviceId)) deps.services().devices.revoke(deviceId);
    deps.connections.drop(deviceId, why);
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

  /** What `remove` does on this board, once the machine is unpaired and its link closed. */
  function forgetHere(machine: MachineRecord): void {
    const { id } = machine;
    // Its tasks come back to the board as the board last saw them: nothing will ever read its log again.
    for (const hold of deps.services().holds.forMachine(id)) deps.services().holds.forceRelease(hold.taskId, "user");
    // What waited for those tasks (an archive, a delete, a move) is due now, not at some later, unrelated pass.
    deps.services().heldIntents.applyDue();
    // And its runs going as the board last heard: nothing will end them now.
    deps.services().sail.endMachineRuns(id, `${machine.name} was removed before this run finished`);
    fleet().remove(id);
    changed();
  }

  /**
   * The reading with the free slots of this board's own store there (ADR 0039): another board's room is no use to this
   * one, whose Sail there may be paused or in its quiet hours. A machine from before `byBoard` says only the most of them;
   * one without a store of this board yet says nothing for it, so the board's own room decides.
   */
  function ownReading(machine: MachineRecord, load: MachineLoad): MachineLoad {
    const { byBoard, freeSlots: most, ...rest } = load;
    const own = byBoard ? byBoard[splitBoardPath(deps.addressOn?.(machine) ?? "").board ?? FIRST_STORE] : most;
    return own === undefined ? rest : { ...rest, freeSlots: own };
  }

  function heartbeat(deviceId: string, load: MachineLoad | null = null): void {
    const machine = fleet()
      .list()
      .find((m) => socketDevices(m.routes).includes(deviceId));
    if (!machine) return;
    if (load) readings.set(machine.id, { reading: ownReading(machine, load), at: clock() });
    fleet().seen(machine.id);
    deps.onHeard?.(machine.id);
  }

  /** A connection is made by the machine, so editing the routes may reorder it, or drop one whose credential is gone. */
  function requireSameConnections(machine: MachineRecord, routes: readonly MachineRoute[]): void {
    const had = socketDevices(machine.routes);
    const has = socketDevices(routes);
    if (has.some((id) => !had.includes(id)) || new Set(has).size !== has.length) {
      throw new AppError("VALIDATION", "A machine adds the connection it opens by connecting, not here.");
    }
    if (had.some((id) => !has.includes(id) && activeDevice(id))) {
      throw new AppError(
        "CONFLICT",
        `${machine.name} connects by itself. Revoke its credential or remove the machine to end that.`,
      );
    }
  }

  async function connectByCode(input: Extract<ConnectMachineInput, { via: "code" }>): Promise<Machine> {
    const url = new URL(input.url).origin;
    let descriptor;
    try {
      // Who is there, before the code is spent: a machine already connected keeps its prefix, whatever was typed.
      const found = await deps.client.describe(url);
      if (!fleet().byInstance(found.instanceId)) requireFreePrefix(input.prefix);
      descriptor = await deps.client.pair(url, input.code, found.instanceId);
    } catch (error) {
      throw asAppError(error);
    }
    return compose(
      remember({
        instanceId: descriptor.instanceId,
        name: input.name ?? descriptor.name,
        prefix: input.prefix,
        routes: [{ kind: "direct", url }],
      }),
    );
  }

  function startInstall(input: Extract<ConnectMachineInput, { via: "ssh" }>): MachineInstall {
    // An install onto a machine already connected (found by its SSH destination) keeps that machine's prefix.
    const known = fleet()
      .list()
      .find((m) => m.routes.some((r) => r.kind === "ssh" && r.target === input.target));
    if (!known) requireFreePrefix(input.prefix);
    // The install script refuses this too, on what is truly installed; this spares the SSH login when it is known.
    if (known?.version && compareReleaseVersions(known.version, BRAND.version) > 0) {
      throw new AppError(
        "CONFLICT",
        `${known.name} runs ${known.version}, newer than this board (${BRAND.version}). Update the board; a machine is never moved back a version.`,
      );
    }
    if (!releaseAvailable) {
      throw new AppError(
        "CONFLICT",
        `This board runs from source, and version ${BRAND.version} has no release to install on another machine.`,
      );
    }
    const job: MachineInstall = {
      id: randomUUID(),
      target: input.target,
      status: "running",
      steps: MACHINE_INSTALL_STEPS.map((s, i) => ({ ...s, status: i === 0 ? "running" : "pending" })),
      error: null,
      log: "",
      machineId: null,
    };
    // What the caller gets is the install as it starts; the list has it as it goes.
    const initial = snapshot(job);
    installs.unshift(job);
    // Ended installs beyond the last few go; a running one is never dropped.
    for (let i = installs.length - 1; i >= 0 && installs.length > MAX_INSTALLS; i--) {
      if (installs[i]?.status !== "running") installs.splice(i, 1);
    }
    const advance = (key: MachineInstallStepKey) => {
      const at = job.steps.findIndex((s) => s.key === key);
      job.steps.forEach((step, i) => {
        step.status = i < at ? "done" : i === at ? "running" : "pending";
      });
      changed();
    };

    const run = async () => {
      const port = input.port ?? null;
      const result = await runSshInstall(
        { target: input.target, port, version: BRAND.version, tailscale: input.tailscale, baseUrl: deps.releaseUrl },
        {
          onStep: advance,
          onLog: (line) => {
            job.log = `${job.log}${line}\n`.slice(-LOG_TAIL);
          },
        },
        deps.spawnSsh,
      );
      advance("pair");
      const ssh: SshMachineRoute = { kind: "ssh", target: input.target, port, remotePort: result.port };
      const tunnel = await deps.open(ssh);
      let descriptor;
      try {
        // The id the install printed: the tunnel must end at the runner just installed, not at whatever else
        // listens on that port there.
        descriptor = await deps.client.pair(tunnel.url, result.code, result.instanceId);
      } finally {
        tunnel.close();
      }
      advance("connect");
      const machine = remember({
        instanceId: descriptor.instanceId,
        name: input.name ?? descriptor.name,
        prefix: input.prefix,
        routes: [
          ssh,
          ...(result.tailscaleIp
            ? [{ kind: "direct" as const, url: `http://${result.tailscaleIp}:${result.port}` }]
            : []),
        ],
      });
      await live.get(machine.id)?.link.check();
      job.machineId = machine.id;
      job.steps.forEach((step) => (step.status = "done"));
      job.status = "done";
    };
    run()
      .catch((error: unknown) => {
        const running = job.steps.find((s) => s.status === "running");
        if (running) running.status = "failed";
        job.status = "failed";
        job.error = messageOf(error);
        if (
          !(error instanceof SshInstallError) &&
          !(error instanceof FleetClientError) &&
          !(error instanceof AppError)
        ) {
          log.warn(`[fleet] install on ${input.target} failed: ${messageOf(error)}`);
        }
      })
      .finally(changed);
    return initial;
  }

  return {
    list: () => ({
      machines: fleet().list().map(compose),
      installs: installs.map(snapshot),
      installCommand: runnerInstallCommand(BRAND.version, { baseUrl: deps.releaseUrl }),
      installCommandTailscale: runnerInstallCommand(BRAND.version, { tailscale: true, baseUrl: deps.releaseUrl }),
      releaseAvailable,
      providersInUse: providersInUse(deps.services()),
      joinAddress: deps.joinAddress(),
    }),

    async connect(input) {
      if (input.via === "code") return { machine: await connectByCode(input), install: null };
      return { machine: null, install: startInstall(input) };
    },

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

    dismissInstall(id) {
      const at = installs.findIndex((job) => job.id === id && job.status !== "running");
      if (at < 0) return;
      installs.splice(at, 1);
      changed();
    },

    update(id, input) {
      if (input.routes !== undefined) requireSameConnections(fleet().get(id), input.routes);
      const machine = fleet().update(id, input);
      if (input.routes !== undefined || !live.has(id)) startLink(machine);
      changed();
      return compose(machine);
    },

    async remove(id) {
      const machine = fleet().get(id);
      const entry = live.get(id);
      const url = entry?.link.url();
      // Told while its route is still open; a machine that can't be reached is unpaired there with `pair revoke`.
      if (url) await deps.client.unpair(targetOf(machine, url));
      else deps.secrets.remove(machine.instanceId);
      closeLink(entry);
      live.delete(id);
      // Its credential was for this machine only, and would let it join again by itself.
      for (const deviceId of socketDevices(machine.routes)) {
        revokeDevice(deviceId, "The board removed this machine.");
      }
      // One it got with a code and hasn't used yet would too.
      for (const { id: deviceId } of deps.services().devices.ofInstance(machine.instanceId)) {
        revokeDevice(deviceId, "The board removed this machine.");
      }
      forgetHere(machine);
    },

    dropHere(id) {
      const machine = fleet()
        .list()
        .find((m) => m.id === id);
      if (!machine) return;
      closeLink(live.get(id));
      live.delete(id);
      forgetHere(machine);
    },

    setForBoard(id, boardId, { on, limits }) {
      const machine = fleet().get(id);
      const boards = deps.boards?.list(id);
      if (!deps.boards || !boards)
        throw new AppError("CONFLICT", "This server has one board, which every machine works for.");
      if (!boards.some((b) => b.id === boardId)) throw new AppError("NOT_FOUND", `Board not found: ${boardId}`);
      if (on !== undefined) deps.boards.set(id, boardId, on);
      if (limits !== undefined) deps.boards.setLimits(id, boardId, limits);
      return compose(fleet().get(machine.id));
    },

    async dropStore(id, boardId) {
      const { machine, entry } = entryOf(id);
      if (entry.capabilities && !entry.capabilities.includes("boards")) return;
      const res = await request(id, `${FLEET_STORES_PATH}/${boardId}`, { method: "DELETE" });
      if (!res.ok) {
        const body = ApiErrorBody.safeParse(await res.json().catch(() => null));
        throw new AppError(
          "CONFLICT",
          `${machine.name} kept its store of the board: ${body.success ? body.data.error.message : res.status}`,
        );
      }
    },

    async manageBoards(id, change) {
      const { machine, entry } = entryOf(id);
      if (!entry.capabilities?.includes("manageBoards")) {
        throw new AppError(
          "CONFLICT",
          `${machine.name} runs a version that can't change its boards from here; update it first.`,
        );
      }
      const json = { "content-type": "application/json" };
      const one = (boardId: string) => `${FLEET_BOARDS_PATH}/${encodeURIComponent(boardId)}`;
      const [path, init]: [string, RequestInit] =
        change.action === "create"
          ? [FLEET_BOARDS_PATH, { method: "POST", headers: json, body: JSON.stringify(change.board) }]
          : change.action === "update"
            ? [one(change.boardId), { method: "PATCH", headers: json, body: JSON.stringify(change.board) }]
            : change.action === "delete"
              ? [one(change.boardId), { method: "DELETE", headers: json, body: JSON.stringify({ name: change.name }) }]
              : [`${one(change.boardId)}/${change.action}`, { method: "POST" }];
      if (entry.link.state().connection !== "connected") {
        throw new AppError("CONFLICT", `${machine.name} isn't connected, so nothing was changed there.`);
      }
      // Archiving waits for the board's runs to stop there.
      const res = await request(id, path, init, { timeoutMs: 60_000 }).catch((error: unknown) => {
        // Lost on the way: the machine may have made the change before it went, so say so rather than that it didn't.
        const why = error instanceof Error ? error.message : String(error);
        throw new AppError(
          "CONFLICT",
          `Lost ${machine.name} before it answered (${why}), so it may or may not have made the change; its boards here show what it did once it is back.`,
        );
      });
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        const refused = ApiErrorBody.safeParse(body);
        if (refused.success)
          throw new AppError(refused.data.error.code, `On ${machine.name}: ${refused.data.error.message}`);
        throw new AppError("CONFLICT", `${machine.name} answered ${res.status}`);
      }
      const answer = MachineBoardsReport.safeParse(body);
      if (answer.success) {
        entry.boardsAskedAt = Date.now();
        keepBoards(id, answer.data);
      }
      logInfo(
        log,
        "fleet",
        `${change.action === "create" ? `made the board ${change.board.name}` : `${change.action}d the board ${change.boardId}`} on ${machine.name}`,
      );
      changed();
      return compose(fleet().get(id));
    },

    machinesChanged(id) {
      const machine = fleet()
        .list()
        .find((m) => m.id === id);
      if (!machine) return;
      const entry = live.get(id);
      if (started && (!entry || entry.shape !== shapeOf(machine))) startLink(machine);
      else void entry?.link.check().catch(() => {});
      changed();
    },

    replace(id, fresh, actor) {
      const old = fleet().get(id);
      const joining = fleet()
        .list()
        .find((m) => m.id === fresh.id);
      const busy = joining && replaceRefusal(old, joining);
      if (busy) throw new AppError("CONFLICT", busy);
      const here = () => deps.services().replacements.replace(id, fresh, actor);
      const { machine, revoked } = deps.boards ? deps.boards.replace(id, fresh.id, actor, here) : here();
      // Done already, by the click before this one.
      if (!joining) return compose(machine);
      for (const deviceId of revoked) deps.connections.drop(deviceId, "Another install has this machine's place.");
      deps.secrets.remove(old.instanceId);
      // Nothing of what either said of itself holds for the record as it is now.
      for (const gone of [joining.id, id]) {
        closeLink(live.get(gone));
        live.delete(gone);
      }
      if (!machine.disconnectedAt) deps.onHeard?.(id);
      startLink(machine);
      logInfo(log, "fleet", `${machine.name} was replaced by the install that had joined as ${joining.name}`);
      // What waited for a task the old install held (an archive, a delete, a move) is due now.
      deps.services().heldIntents.applyDue();
      changed();
      return compose(machine);
    },

    async check(id) {
      const { entry } = entryOf(id);
      await entry.link.check();
      return compose(fleet().get(id));
    },

    async checkReadiness(id) {
      const { entry } = entryOf(id);
      const at = entry.ssh?.checkedAt ? Date.parse(entry.ssh.checkedAt) : 0;
      await Promise.all([Date.now() - at > SSH_CHECK_REUSE_MS ? refreshSsh(id) : entry.sshRunning, entry.link.check()]);
      return compose(fleet().get(id));
    },

    async repair(id, code) {
      const { machine, entry } = entryOf(id);
      if (connectionDevice(reachableUrl(machine, entry)) !== null) {
        throw new AppError("CONFLICT", `${machine.name} connects by itself, with a credential instead of a code.`);
      }
      try {
        await deps.client.pair(reachableUrl(machine, entry), code, machine.instanceId);
      } catch (error) {
        throw asAppError(error);
      }
      await entry.link.check();
      return compose(fleet().get(id));
    },

    async requestUpdate(id, now) {
      const { machine, entry } = entryOf(id);
      if (!releaseAvailable) {
        throw new AppError("CONFLICT", `Version ${BRAND.version} of this board has no release to update a machine to.`);
      }
      // Migrations only go forward: old code on a database a newer version has migrated may not even start.
      if (machine.version !== null && compareReleaseVersions(machine.version, BRAND.version) > 0) {
        throw new AppError(
          "CONFLICT",
          `${machine.name} runs ${machine.version}, newer than this board (${BRAND.version}). Update the board; a machine is never moved back a version.`,
        );
      }
      if (entry.updatesWithApp) {
        throw new AppError(
          "CONFLICT",
          `${machine.name} runs tasks inside ${BRAND.name} there, which updates itself: update ${BRAND.name} on ${machine.name}.`,
        );
      }
      await sendUpdate(machine, reachableUrl(machine, entry), now);
      changed();
      return compose(fleet().get(id));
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

    waitFor: (id, project) => machineWait(compose(fleet().get(id)), project, providersInUse(deps.services())),

    reading(id) {
      const last = readings.get(id);
      return last ? { reading: last.reading, ageMs: Math.max(0, clock() - last.at) } : null;
    },

    can(id, capability) {
      const machine = fleet()
        .list()
        .find((m) => m.id === id);
      if (machine && notForThisBoard(machine)) return false;
      return live.get(id)?.capabilities?.includes(capability) ?? null;
    },
    // A machine with no link yet gets one with its first request.
    comingUp: (id) => (live.get(id)?.link.state().connection ?? "connecting") === "connecting",

    checkouts: (id) => live.get(id)?.status?.checkouts ?? null,

    clonesProjects: (id) => clonesProjects(live.get(id)),

    async refresh(id) {
      await live
        .get(id)
        ?.link.check()
        .catch(() => {});
    },

    request,

    start() {
      if (started) return;
      started = true;
      for (const machine of fleet().list()) if (!live.has(machine.id)) startLink(machine);
    },

    stop() {
      started = false;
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
