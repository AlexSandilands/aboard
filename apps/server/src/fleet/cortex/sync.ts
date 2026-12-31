import type { RunCaller } from "../../mcp/sentRunTools.ts";
import {
  SAIL_ACTIVE_STATUSES,
  RUN_HERE,
  listAllows,
  machineListOf,
  machineListPhrase,
  CleanedTask,
  fleetTaskCleanPath,
  type CarriedTask,
  type StopTaskBody,
  type GiveUpBody,
  type CleanTaskRequest,
  type KeptWorktree,
  agentAtWorkOn,
  ApiErrorBody,
  CallToolParams,
  ChangesResponse,
  FLEET_CHANGES_PATH,
  fleetTaskGiveUpPath,
  fleetLinkStatusPath,
  linkMachineOf,
  LINK_STATUS_MAX,
  outForReview,
  LinkStatusReply,
  type LinkStatusRequest,
  fleetTaskStopPath,
  GaveUp,
  AttachmentParams,
  FindTaskParams,
  StartCheckParams,
  type StartCheckReply,
  StartGrantParams,
  type StartGrantReply,
  TaskLinksParams,
  type AttachmentReply,
  type FoundTaskReply,
  type TaskLinksReply,
  StoppedWork,
  type FenceFloors,
  taskLabel,
  type AgentSessionRef,
  type CallToolReply,
  type HandBackReason,
  type TaskLink,
  type TaskDetail,
  type TaskStatus,
  type TaskSummary,
  handsOverAtLaunch,
  taskTarget,
} from "@repo/contracts";
import type { EventBus } from "../../bus.ts";
import { mergedHeadsOf } from "../../sail/worktrees.ts";
import { startRefusalOf } from "../../sail/automations/startPlanned.ts";
import { AppError } from "../../errors.ts";
import type { ApplyResult } from "../../services/machines/holds.ts";
import type { Services } from "../../services/types.ts";
import type { RunGit } from "../../integrations/backup/backup.ts";
import { elapsed, logInfo, messageOf, type Logger } from "../../integrations/util.ts";
import { carriedTask } from "../shared/repositoryOf.ts";
import type { MachineContact } from "./contact.ts";
import type { HeldFreshness } from "./freshness.ts";
import type { FleetIntegration } from "./index.ts";
import type { RemoteWork } from "./remoteWork.ts";
import type { AskedOver } from "./connections.ts";
import { track } from "../../integrations/loopMonitor.ts";

// A board's side of tasks on its machines, live (docs/features/fleet.md#held-tasks): handing a task to a machine and
// taking it back, reading the machine's change log and applying it, and answering what the machine asks. A machine keeps
// no copy of a task: each call about one carries it (ADR 0042). What is stored is services/holds.

/** How long one read of a machine's log is held open while it has nothing to say. */
const POLL_WAIT_MS = 8_000;
/** On top of the wait: the request itself. */
const POLL_MARGIN_MS = 10_000;
/** A hand-back removes the task's worktrees on the machine before it answers. */
const HAND_BACK_TIMEOUT_MS = 2 * 60_000;
const RETRY_MIN_MS = 2_000;
const RETRY_MAX_MS = 30_000;
/** How long a finished task the machine wouldn't give back yet (still busy there) waits before it is asked again. */
export const HAND_BACK_RETRY_MS = 2 * 60_000;
/** Who takes a finished task back, in the Logbook. */
const HAND_BACK_ACTOR = "board";

/** A machine that won't give a finished task back yet: something still works on it there. */
class HandBackRefused extends Error {
  override name = "HandBackRefused";
}

/** The task changed while its machine answered a hand-back: nothing is released, and nothing failed. */
class HandBackSuperseded extends AppError {
  constructor(message: string) {
    super("CONFLICT", message);
    this.name = "HandBackSuperseded";
  }
}

/** Per task a machine held when its links were read: the hold's generation then, and the ids of its links there. */
type ReadLinks = Map<string, { generation: number; links: Set<string> }>;

/** Why a finished task comes back by itself, or null for one that isn't finished. */
function handBackReason(task: TaskSummary): HandBackReason | null {
  if (task.archivedAt !== null) return "archived";
  if (task.status !== "done") return null;
  return task.resolution === "wont_do" ? "wont_do" : "done";
}

/**
 * Why a start Cortex sent `machineId` mustn't launch there because its task moved since (startCheck): held by another
 * machine now, or taken from this one with its give-up still owed. Null while it is still this machine's to start.
 */
function movedFrom(s: Services, runId: string, machineId: string): string | null {
  const taskId = s.sail.run(runId).taskId;
  if (!taskId) return null;
  const hold = s.holds.get(taskId);
  if (hold && hold.machineId !== machineId) return `its task was moved to ${s.fleet.get(hold.machineId).name}`;
  if (s.holds.loss(taskId, machineId)) return "its task was taken from this machine";
  return null;
}

const STOP_TIMEOUT_MS = 60_000;
/** Stopping an agent and pushing what it left: git, over a machine's own connection. */
const GIVE_UP_TIMEOUT_MS = 5 * 60_000;

/** Runs one of this board's MCP tools for a machine that asked. */
export type CallTool = (params: CallToolParams, machineId: string) => Promise<CallToolReply>;

export interface FleetSyncDeps {
  services: () => Services;
  fleet: Pick<FleetIntegration, "request" | "list"> & Partial<Pick<FleetIntegration, "waitFor">>;
  /** What a machine needs before it works on a task: the board's settings. */
  work?: Pick<RemoteWork, "syncSettings" | "observeSettings">;
  /** Sends a machine the board's Sail when it changed, so it runs the board's work without a task by it. */
  sail?: {
    sync(machineId: string): Promise<void>;
    /** What the machine says it has of the board's Sail, read with its log. */
    observe(machineId: string, held: ChangesResponse["sail"]): void;
    /** The same, once its log has been applied to its end. */
    settled?(machineId: string, held: ChangesResponse["sail"]): void;
  };
  bus: EventBus;
  runGit: RunGit;
  /** Notices the machines nothing is heard from (contact.ts), for as long as this runs. */
  contact?: Pick<MachineContact, "start" | "stop" | "saveUptime">;
  /** Told how each round ended, so what judges a held task waits for its log after a wake. */
  freshness?: HeldFreshness;
  /** Fetches an image this server keeps only in its bucket (one restored before its images came back). */
  bringImage?: (id: string) => Promise<void>;
  /** Tests: how long a read of a machine's log is held open, and the first wait after a failed one. */
  pollWaitMs?: number;
  retryMs?: number;
  now?: () => Date;
  log?: Logger;
}

export interface HandOverOptions {
  forRun?: string;
  /**
   * Called once this hand-over is the only one of the task going on, before anything is awaited or sent; what it throws
   * refuses the hand-over. Any machine's pick is recorded here, so a start that loses the race to hand the task over
   * never writes over the pick of the one that won (ADR 0039).
   */
  owned?: () => void;
  /**
   * The user's pick for a started task no machine has: saved as its Run on in the same write, and `approving` (the
   * task's version as they saw it) approves it, as handing it over by hand does.
   */
  picked?: { approving: string | undefined };
}

/** What became of a task an agent on a machine moved (`FleetSync.moveFrom`). */
export interface MovedFrom<T> {
  moved: T;
  /** The machine has the task since this move. */
  taken: boolean;
  /** Why the machine couldn't take the task the move started; null when it did, or nothing was to be taken. */
  refused: string | null;
}

export interface FleetSync {
  /**
   * Hands a task to a connected machine: it runs there from now on, and its work is sent there with the task (ADR 0042).
   */
  handOver(taskId: string, machineId: string, actor: string, opts?: HandOverOptions): Promise<TaskDetail>;
  /**
   * Runs `move`, an agent on `machineId` moving the task to `status`. A move that starts a task no machine holds puts it
   * on that machine in the same write: the work is there already. A machine that can't take it stops no move; a task the
   * user set to run on another machine itself isn't moved (CONFLICT).
   */
  moveFrom<T>(taskId: string, machineId: string, status: TaskStatus, actor: string, move: () => T): MovedFrom<T>;
  /** Whether the task is being handed to a machine right now, from the call until the board holds it or it failed. */
  handingOver(taskId: string): boolean;
  /**
   * Takes a task back: it no longer runs on its machine, which is told to stop and push what it has (now, or once it is
   * reached). `force` is said in the Logbook.
   */
  release(taskId: string, opts: { force?: boolean }, actor: string): Promise<TaskDetail | null>;
  /**
   * Tells a machine of the tasks it lost while it was away, then takes back, by itself, each finished task (Done, Won't
   * do or archived) the machine holds and nothing works on any more (fleet.md#handing-a-finished-task-back), with its
   * worktrees there cleaned up. Runs after a read of the machine's log; a call while one is going for the machine does
   * nothing. Never throws.
   */
  handBackFinished(machineId: string): Promise<void>;
  /**
   * The user taking a started task back to this machine (fleet.md#pulling-a-task-back): refused (CONFLICT) while a run
   * for it is going there; otherwise the task is released and set to run here from now on. Null when it is gone.
   */
  pullBack(taskId: string, opts: { force?: boolean }, actor: string): Promise<TaskDetail | null>;
  /**
   * Moves a task from the machine holding it to another, on the user's word (fleet.md#reassigning-a-task): it runs on
   * the new one at once, and the old one stops and pushes what it has left, now or once it is reached.
   */
  reassign(taskId: string, machineId: string, actor: string): Promise<TaskDetail>;
  /**
   * Tells each machine that lost one of these tasks and hasn't been told, waiting up to `withinMs` for the answers: before
   * a task leaves the board, whose store on the machine is the one with its work, sessions and fence
   * (fleet.md#the-old-machine-gives-up). A give-up still going then goes on in the background. Answers each loss still
   * untold.
   */
  settleLosses(taskIds: readonly string[], withinMs: number): Promise<Array<{ taskId: string; machineId: string }>>;
  /**
   * Stops what works on a task on the machine holding it (fleet.md#stopping-a-running-task); null for a task the board
   * holds. The task stays there. Throws CONFLICT for a machine that can't be reached, or is too old for it. `fence`: the
   * stop's fence count (`holds.stopped`), which the machine refuses what was sent before by.
   */
  stopHeld(taskId: string, fence?: number): Promise<StoppedWork | null>;
  /**
   * Stops what works on a task on one machine, which needn't hold it: an agent Cortex sent there for a task no machine
   * holds (`sentTo`). Throws as `stopHeld`.
   */
  stopOn(taskId: string, machineId: string, fence?: number): Promise<StoppedWork>;
  /**
   * One round with a machine: reads its log (holding the read open up to `wait` ms), applies it and answers what it
   * asked. Throws when the machine can't be reached.
   */
  pump(machineId: string, opts?: { wait?: number }): Promise<ApplyResult>;
  /**
   * Answers what a machine asked over its connection (ADR 0042): the result, or a throw with why not. `over`: the
   * connection it came on, which a start grant is bound to (ADR 0048).
   */
  ask(machineId: string, method: string, params: unknown, over?: AskedOver): Promise<unknown>;
  /**
   * Each loss the machine is owed, by its count, each stop sent to it it hasn't kept, and each stop's count of a task
   * it holds or runs: sent as its connection opens, before any start grant (ADR 0048).
   */
  owed(machineId: string): FenceFloors["fences"];
  /** How a machine's tool calls are run; set once the app that serves them exists. */
  setToolCaller(call: CallTool): void;
  /** How what a run sent to a machine asks is answered, on a cloud server; set as `setToolCaller`. */
  setRunCaller(call: RunCaller): void;
  start(): void;
  stop(): void;
  /** Writes down what is still kept in memory of the board's machines, before the board becomes read-only. */
  beforeReadOnly(): void;
}

/** What one `LinkStatusRequest` takes at a time. */
const inPages = <T>(all: readonly T[]): T[][] =>
  Array.from({ length: Math.ceil(all.length / LINK_STATUS_MAX) }, (_, i) =>
    all.slice(i * LINK_STATUS_MAX, (i + 1) * LINK_STATUS_MAX),
  );

/**
 * The sessions in as few lists as leave each id to one harness, usually one: two harnesses may use one id, and a runner
 * from before it said whose status it answers with tells them apart only when they are asked about separately.
 */
function oneHarnessPerId<T extends { ref: Pick<AgentSessionRef, "harness" | "sessionId"> }>(
  sessions: readonly T[],
): T[][] {
  const harnesses = new Map<string, string[]>();
  const lists: T[][] = [];
  for (const session of sessions) {
    const { harness, sessionId } = session.ref;
    const seen = harnesses.get(sessionId.toLowerCase()) ?? [];
    if (!seen.includes(harness)) harnesses.set(sessionId.toLowerCase(), [...seen, harness]);
    const nth = seen.includes(harness) ? seen.indexOf(harness) : seen.length;
    (lists[nth] ??= []).push(session);
  }
  return lists;
}

export function createFleetSync(deps: FleetSyncDeps): FleetSync {
  const log = deps.log ?? console;
  const now = deps.now ?? (() => new Date());
  const pollWaitMs = deps.pollWaitMs ?? POLL_WAIT_MS;
  const retryMinMs = deps.retryMs ?? RETRY_MIN_MS;
  const services = () => deps.services();
  let callTool: CallTool | null = null;
  let callRun: RunCaller | null = null;
  let started = false;
  /** Tasks being handed over: two at once would both record a hold. */
  const handing = new Set<string>();
  const loops = new Set<string>();
  /** Tasks machines are being told they lost, as `machine:task`, each with its answer still to come. */
  const givingUp = new Map<string, Promise<boolean>>();
  /** When a machine last refused a give-up, by `machine:task`: the read pass asks again after HAND_BACK_RETRY_MS. */
  const giveUpRefusedAt = new Map<string, number>();
  /** Per machine, the log position replay is stuck at, once it has been reported. */
  const unreadable = new Map<string, number>();

  const json = (body: unknown): RequestInit => ({
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  const refusal = async (res: Response, machineName: string): Promise<string> => {
    const body = ApiErrorBody.safeParse(await res.json().catch(() => null));
    if (body.success) return body.data.error.message;
    return res.status === 404
      ? `${machineName} runs a version that can't hold tasks; update it first`
      : `${machineName} answered ${res.status}`;
  };

  /** The answer to what a Cortex runner asked over its connection (ADR 0042); throws the refusal. */
  async function answer(machineId: string, method: string, params: unknown, over?: AskedOver): Promise<unknown> {
    if (method === "callTool") {
      if (!callTool) throw new Error("This board can't run tools for a machine yet");
      return callTool(CallToolParams.parse(params), machineId);
    }
    if (method === "attachment") {
      // An image of a task, for an agent on a machine that keeps no copies (ADR 0042) to open as a file there.
      const { id } = AttachmentParams.parse(params);
      await deps.bringImage?.(id);
      const { attachment, bytes } = services().attachments.read(id);
      return {
        filename: attachment.filename,
        mime: attachment.mime,
        data: bytes.toString("base64"),
      } satisfies AttachmentReply;
    }
    if (method === "findTask") {
      const { ref } = FindTaskParams.parse(params);
      let found: FoundTaskReply = null;
      try {
        const task = services().tasks.summary(services().tasks.resolveId(ref));
        found = { id: task.id, title: task.title, label: taskLabel(task) };
      } catch {
        // Names no task on this board.
      }
      return found;
    }
    if (method === "startCheck") {
      // A start Cortex sent this machine, about to launch there: the same rule as Start planned's own (startRefusalOf).
      const { runId } = StartCheckParams.parse(params);
      const s = services();
      let sentHere = false;
      try {
        const run = s.sail.run(runId);
        // Where Cortex sent it (`ranOn`, as a folder project's task has no hold), or the machine holding its task.
        sentHere = s.sail.ranOnOf(run) === machineId || s.sail.workedOn(run) === machineId;
      } catch {
        // No such run: refused below.
      }
      if (!sentHere) return { refusal: "Sail's start of it wasn't sent to this machine" } satisfies StartCheckReply;
      // Sent here, but the task was moved or taken from here since (a reassign or a pull-back doesn't clear `ranOn`).
      const moved = movedFrom(s, runId, machineId);
      if (moved) return { refusal: moved } satisfies StartCheckReply;
      const refused = startRefusalOf(s, runId);
      return (
        refused ? { refusal: refused.why, ...(refused.giveBack ? { liveAgent: true } : {}) } : { refusal: null }
      ) satisfies StartCheckReply;
    }
    if (method === "startGrant") {
      // Leave to start a task's work, bound to the connection it was asked over (ADR 0048).
      const { taskId, fence, runId } = StartGrantParams.parse(params);
      const refuse = (why: string, retryAt: string | null = null): StartGrantReply => ({
        granted: false,
        refusal: why,
        retryAt,
      });
      if (!over?.live()) return refuse("it was asked over a connection that isn't this machine's any more");
      // What the machine lost while it was away reaches it first: until then nothing it had may start.
      if (!over.revoked()) {
        return refuse(
          "the board is still telling this machine what it lost",
          new Date(now().getTime() + 2_000).toISOString(),
        );
      }
      if (runId !== undefined) {
        // A run Cortex keeps goes only where it sent it, or to the machine holding its task. One it doesn't keep (an
        // agent run outside Sail's record) is judged by the task's count and hold alone, below.
        const s = services();
        let elsewhere = false;
        try {
          const run = s.sail.run(runId);
          elsewhere =
            run.taskId !== taskId || (s.sail.ranOnOf(run) !== machineId && s.sail.workedOn(run) !== machineId);
        } catch {
          // Not a run Cortex keeps.
        }
        if (elsewhere) return refuse("Sail's run of it wasn't sent to this machine");
      }
      return services().holds.grantStart(taskId, machineId, fence);
    }
    if (method === "taskLinks") {
      // A machine stopping what works on a task it was carried: the threads linked since the task was sent too.
      const { taskId } = TaskLinksParams.parse(params);
      return { links: services().tasks.summary(taskId).links } satisfies TaskLinksReply;
    }
    if (callRun && (method === "callRunTool" || method === "findRunPr")) return callRun(method, params, machineId);
    // A newer runner asking for something this board doesn't know.
    throw new Error(`This board doesn't know "${method}"`);
  }

  async function pump(machineId: string, opts: { wait?: number } = {}): Promise<ApplyResult> {
    const startedAt = now();
    try {
      const result = await round(machineId, opts);
      // An entry the board can't read holds replay where it is: the rest is as current as it will get for now.
      deps.freshness?.round(machineId, startedAt, result.more && !result.error ? "behind" : "caught_up");
      return result;
    } catch (error) {
      deps.freshness?.round(machineId, startedAt, "unreachable");
      throw error;
    }
  }

  async function round(machineId: string, opts: { wait?: number }): Promise<ApplyResult> {
    // Sent when they changed since the last round: rules run on the machine by them (whether a move opens a review).
    await track("settings to a machine", async () => {
      await deps.work?.syncSettings(machineId).catch(() => {});
      await deps.sail?.sync(machineId).catch(() => {});
    });
    const position = services().holds.position(machineId);
    const { instanceId } = services().fleet.get(machineId);
    const wait = opts.wait ?? 0;
    const query = new URLSearchParams({
      after: String(position.appliedLogId),
      wait: String(wait),
      ...(position.epoch ? { epoch: position.epoch } : {}),
    });
    const res = await deps.fleet.request(machineId, `${FLEET_CHANGES_PATH}?${query.toString()}`, undefined, {
      timeoutMs: wait + POLL_MARGIN_MS,
    });
    if (!res.ok) throw new AppError("CONFLICT", await refusal(res, services().fleet.get(machineId).name));
    const changes = ChangesResponse.parse(await res.json());
    deps.sail?.observe(machineId, changes.sail);
    // The next round sends the settings again if the machine has lost them.
    deps.work?.observeSettings(machineId, changes.settingsRevision);
    // Another install has the machine's place since this was asked: the answer is the old one's.
    if (services().fleet.get(machineId).instanceId !== instanceId) {
      throw new AppError("CONFLICT", "The machine was replaced while its log was read");
    }
    // Only the work on the answer: the wait for it is most of each round, and would be "running" in every stall.
    const result = track("a machine's log", () => services().holds.apply(machineId, changes));
    // Said once per entry: the loop comes back to it until the board can read it.
    if (result.error && unreadable.get(machineId) !== result.appliedLogId) {
      unreadable.set(machineId, result.appliedLogId);
      log.warn(`[fleet] ${services().fleet.get(machineId).name}'s log: ${result.error}`);
    }
    if (!result.error) unreadable.delete(machineId);
    if (!result.error && !result.more) deps.sail?.settled?.(machineId, changes.sail);
    return result;
  }

  const connectedTo = (machineId: string): boolean =>
    deps.fleet.list().machines.find((m) => m.id === machineId)?.connection === "connected";

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms).unref();
    });

  /** Reads one machine's log for as long as the board runs and still knows the machine. */
  async function loop(machineId: string): Promise<void> {
    let delay = retryMinMs;
    /** Since when the machine's log couldn't be read, and how many rounds failed: said once down, once back. */
    let down: { since: number; failures: number } | null = null;
    try {
      const running = () => started;
      while (running()) {
        const machine = services()
          .fleet.list()
          .find((m) => m.id === machineId);
        if (!machine) return;
        // Read here, with the check above: a failed round can end after the board's database has closed.
        const name = () => machine.name;
        try {
          const result = await pump(machineId, { wait: pollWaitMs });
          // An entry this board can't read stays where it is, and the runner answers at once while it does: wait
          // as for a machine that can't be reached, rather than ask again straight away.
          if (result.error) throw new Error(result.error);
          delay = retryMinMs;
          if (down) {
            const failures = down.failures;
            logInfo(
              log,
              "fleet",
              `reading ${name()}'s log again after ${elapsed(now().getTime() - down.since)} (${failures} failed round${failures === 1 ? "" : "s"})`,
            );
            down = null;
          }
          // After the read, not inside it. Not awaited, so the loop goes on reading while it does; a pass already going
          // for the machine makes this one do nothing.
          if (!result.more) void track("hand back finished tasks", () => handBackFinished(machineId));
        } catch (error) {
          // Its board stopped while the round was open, by being archived say: nothing failed, and nothing retries.
          if (!running()) return;
          if (down) down.failures++;
          else {
            down = { since: now().getTime(), failures: 1 };
            logInfo(log, "fleet", `can't read ${name()}'s log, retrying with backoff: ${messageOf(error)}`);
          }
          // Not connected, or it dropped: the link keeps trying its routes, and this waits for it.
          await sleep(delay);
          delay = Math.min(delay * 2, RETRY_MAX_MS);
        }
      }
    } finally {
      loops.delete(machineId);
    }
  }

  const startLoops = (): void => {
    if (!started) return;
    for (const machine of services().fleet.list()) {
      if (loops.has(machine.id)) continue;
      loops.add(machine.id);
      void loop(machine.id);
    }
  };

  // A machine connected after the board started gets its loop then.
  deps.bus.subscribe((event) => {
    if (event.type === "fleet.changed") startLoops();
  });

  function handOverOne(taskId: string, machineId: string, actor: string, opts: HandOverOptions = {}): TaskDetail {
    const task = services().tasks.summary(taskId);
    if (handing.has(taskId)) {
      throw new AppError("CONFLICT", `${taskLabel(task)} is already being handed over; try again once it has been`);
    }
    handing.add(taskId);
    try {
      opts.owned?.();
      const { picked } = opts;
      if (!picked) return place(task, machineId, actor, opts);
      return services().holds.inOneWrite(() => {
        services().approvals.assertMayPlace(taskId);
        services().approvals.start(taskId, { seen: picked.approving, machineId });
        services().tasks.setRunOn(taskId, machineId, actor, { placing: true });
        return place(task, machineId, actor, opts);
      });
    } finally {
      handing.delete(taskId);
    }
  }

  function moveFrom<T>(
    taskId: string,
    machineId: string,
    status: TaskStatus,
    actor: string,
    move: () => T,
  ): MovedFrom<T> {
    const s = services();
    const task = s.tasks.summary(taskId);
    // Not to Done: a finished task would only be handed back.
    if (!handsOverAtLaunch(task) || (status !== "in_progress" && status !== "review")) {
      return { moved: move(), taken: false, refused: null };
    }
    const picked = s.fleet.list().find((m) => m.id === task.runOn);
    if (picked && picked.id !== machineId) {
      throw new AppError(
        "CONFLICT",
        `${taskLabel(task)} is set to run on ${picked.name}, not on ${s.fleet.get(machineId).name}, so it wasn't moved. ` +
          `Start it on ${picked.name} with start_task_thread, or ask the user to change where it runs; don't change its ` +
          "machine yourself.",
      );
    }
    // The same for a machine its own list leaves out. An epic's or a project's choice is only where its tasks go by
    // themselves, so it doesn't stop a session the user started somewhere else.
    const list = machineListOf(task.runOn);
    if (list && !listAllows(list, machineId)) {
      throw new AppError(
        "CONFLICT",
        `${taskLabel(task)} is set to run on ${machineListPhrase(list, s.fleet.list())}, not on ` +
          `${s.fleet.get(machineId).name}, so it wasn't moved. Start it with start_task_thread, which picks one of the ` +
          "machines it may run on, or ask the user to change where it runs; don't change its machines yourself.",
      );
    }
    const done = s.holds.inOneWrite(() => {
      let refused: string | null = null;
      try {
        // Placed before the move, which opens a local review round only for a task on a machine. What refuses it does so
        // before it writes anything, so the move can go on in this write.
        handOverOne(taskId, machineId, actor);
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        refused = error.message;
      }
      return { moved: move(), taken: refused === null, refused };
    });
    if (done.taken) logPlaced(s.tasks.summary(taskId));
    return done;
  }

  /** The hand-over (ADR 0042): the task runs on the machine from now on, and nothing is sent it. */
  function place(
    task: TaskSummary,
    machineId: string,
    actor: string,
    opts: HandOverOptions,
    from?: string,
  ): TaskDetail {
    const machine = services().fleet.get(machineId);
    const listed = deps.fleet.list().machines.find((m) => m.id === machineId);
    // Set to No, it takes nothing new and finishes what it holds.
    if (listed?.takesWork === "no") {
      throw new AppError(
        "CONFLICT",
        `${machine.name} doesn't take new work. Change Takes new work for it in Settings → Cortex to give it tasks.`,
      );
    }
    // What the user must do comes first: approving the task, as a hand-over says (holds.place checks it again).
    if (!from) services().approvals.assertApproved(task.id);
    // Connected but too old to take it: what to do about it, rather than that it can't.
    if (listed?.connection === "needs-update") {
      throw new AppError(
        "CONFLICT",
        listed.error ?? `${machine.name} needs an update first. Update it to give it tasks.`,
      );
    }
    // Nothing would start there meanwhile, and the task is free to go elsewhere until it is.
    if (!connectedTo(machineId)) throw new AppError("CONFLICT", `${machine.name} isn't connected`);
    // Nor in a project the machine has no folder for: the user chooses it there first (ADR 0019).
    const project = services().projects.get(task.projectId);
    const wait = deps.fleet.waitFor?.(machineId, project, undefined, taskTarget(task));
    if (wait?.reason === "not-set-up") {
      throw new AppError("CONFLICT", `${wait.detail}: choose its folder there under Settings › Projects`);
    }
    // From before target branches: it would start the task from the default branch.
    if (wait?.reason === "update") throw new AppError("CONFLICT", wait.detail);
    // A project made by machine and folder has no repository, so the check above doesn't see it: what the machine said
    // of the folder does, as Run on asks it.
    services().projects.machineChoice(task.projectId, machineId);
    return services().holds.place(task.id, machineId, actor, {
      ...(opts.forRun ? { forRun: opts.forRun } : {}),
      ...(from ? { from } : {}),
    });
  }

  /** Once it is saved: a hand-over in a write that is undone after it says nothing. */
  const logPlaced = (detail: TaskSummary, forRun?: string): void =>
    logInfo(log, "fleet", `${taskLabel(detail)} runs on ${detail.hold?.machineName}${forRun ? " for a run" : ""}`);

  /** The task as it goes to the machine it runs on, with work for it (ADR 0042). */
  const carriedTo = async (taskId: string, machineId: string): Promise<CarriedTask> => {
    const task = services().tasks.summary(taskId);
    return carriedTask(task, services().projects.get(task.projectId), machineId, deps.runGit);
  };

  /**
   * Telling a machine the board has done with a task there (ADR 0042): it removes the worktrees it made for it that hold
   * nothing to lose, and answers the ones it kept. Throws when the machine can't be reached or is busy with the task.
   */
  async function cleanThere(
    task: TaskSummary,
    machineId: string,
    opts: { onlyMerged?: boolean } = {},
  ): Promise<KeptWorktree[]> {
    const machine = services().fleet.get(machineId);
    // Cortex has no worktrees of its own: a run's is the machine's, and only the runs that went to this machine name one
    // there. Another machine's may name the same path, which here is something else. The machine keeps only those under
    // its own folder.
    const worktrees = services()
      .sail.runsForTask(task.id, 50)
      .flatMap((run) => (run.worktreePath && services().sail.ranOnOf(run) === machineId ? [run.worktreePath] : []));
    const body: CleanTaskRequest = {
      carried: await carriedTo(task.id, machineId),
      mergedHeads: mergedHeadsOf(task.links),
      worktrees: [...new Set(worktrees)],
      onlyMerged: opts.onlyMerged ?? false,
    };
    const res = await deps.fleet.request(machineId, fleetTaskCleanPath(task.id), json(body), {
      timeoutMs: HAND_BACK_TIMEOUT_MS,
    });
    if (res.status === 409) throw new HandBackRefused(await refusal(res, machine.name));
    if (!res.ok) throw new AppError("CONFLICT", await refusal(res, machine.name));
    return CleanedTask.parse(await res.json()).kept;
  }

  /**
   * Telling a machine it no longer has a task (ADR 0042): it stops what works on it there and pushes what it
   * can, and its report goes in the Logbook. Then its worktrees for the task that hold nothing to lose are removed.
   * True once it has answered; a machine away or busy is asked again with its next read (handBackFinished).
   */
  function giveUpThere(machineId: string, taskId: string): Promise<boolean> {
    // By the loss it answers: a reply to an earlier one, late, leaves the next loss of the task to its own give-up.
    const loss = services().holds.loss(taskId, machineId);
    const seq = loss?.seq ?? null;
    const key = `${machineId}:${taskId}:${seq ?? ""}`;
    const going = givingUp.get(key);
    if (going) return going;
    const next = (async () => {
      const { name } = services().fleet.get(machineId);
      try {
        if (!connectedTo(machineId)) return false;
        const here = onBoard(taskId);
        // Deleted since, or gone with a restore: nothing to carry and nothing on the board for its work to go to, but
        // what works on it there is still stopped, by the task's id.
        const res = await deps.fleet.request(
          machineId,
          fleetTaskGiveUpPath(taskId),
          json({
            ...(here ? { carried: await carriedTo(taskId, machineId) } : {}),
            // What was sent there before the loss, its request late or retried, is refused there.
            ...(seq !== null ? { fence: seq } : {}),
            // What a restore replaced: a session the restored task doesn't name still runs there.
            ...(loss?.links.length ? { links: loss.links } : {}),
          } satisfies GiveUpBody),
          { timeoutMs: GIVE_UP_TIMEOUT_MS },
        );
        if (!res.ok) {
          // It answered, and would likely answer the same: asked again after a while, not on every read.
          giveUpRefusedAt.set(`${machineId}:${taskId}`, now().getTime());
          throw new Error(await refusal(res, name));
        }
        const report = GaveUp.parse(await res.json());
        if (!here) {
          const stopped = report.stopped.length ? report.stopped.join(", ") : "nothing";
          logInfo(log, "fleet", `${name} stopped a task no longer on the board (${taskId}): ${stopped}`);
          services().holds.gaveUp(taskId, machineId, { ...report, stopped: [], left: [], pushed: [], kept: [] }, seq);
          giveUpRefusedAt.delete(`${machineId}:${taskId}`);
          return true;
        }
        services().holds.gaveUp(taskId, machineId, report, seq);
        // What it pushed is safe: what is left there of the task is only in the way. Not again if this fails.
        const task = services().tasks.summary(taskId);
        if (services().holds.get(taskId)?.machineId !== machineId) {
          try {
            const kept = await cleanThere(task, machineId);
            if (kept.length) {
              const where = kept.map((k) => `${k.path} (${k.why})`).join(", ");
              logInfo(log, "fleet", `${name} kept worktrees of ${taskLabel(task)}: ${where}`);
            }
          } catch (error) {
            logInfo(log, "fleet", `${name} kept ${taskLabel(task)}'s worktrees: ${messageOf(error)}`);
          }
        }
        giveUpRefusedAt.delete(`${machineId}:${taskId}`);
        return true;
      } catch (error) {
        log.warn(`[fleet] ${name} couldn't stop and push a task it no longer has: ${messageOf(error)}`);
        return false;
      }
    })();
    givingUp.set(key, next);
    // Once it is settled, not from inside: an answer that comes before the first await would be forgotten before it is
    // remembered, and stay there for good.
    void next.finally(() => {
      if (givingUp.get(key) === next) givingUp.delete(key);
    });
    return next;
  }

  /**
   * Asks the machine how the sessions and threads it started for the tasks it holds are doing, and stores
   * each answer on its link (ADR 0042). With no copy there, nothing else brings their status back, and whether a
   * finished task may be let go is judged on it, and only on what it read: each held task's hold and its links there as
   * they were asked about (`ReadLinks`), without those whose T3 Code threads it couldn't read. Null when the machine
   * couldn't be asked: nothing is judged then.
   *
   * The sessions and threads there of epics, which no machine holds, and of Planned tasks it doesn't hold are asked
   * about too, by the machine their links name (`links.namingMachine`): a planning chat the user opened holds Start
   * planned back until it is known to be done. There is nothing to let go of for those, so they aren't in the answer.
   */
  async function readLinksThere(machineId: string): Promise<ReadLinks | null> {
    const s = services();
    const { instanceId, name } = s.fleet.get(machineId);
    // Each task's hold as it was asked about: an answer for one taken back or moved meanwhile is late, and brings
    // nothing back (its sessions became unknown as it was released).
    const asked: ReadLinks = new Map();
    const reviewing = new Set<string>();
    const held = s.holds.forMachine(machineId).flatMap((hold) => {
      try {
        const task = s.tasks.summary(hold.taskId);
        const found = task.links.filter((link) => linkMachineOf(link) === instanceId);
        if (outForReview(task, s.reviews.effectiveAutoReview(task.id))) {
          for (const l of found) if (l.kind === "t3_thread") reviewing.add(l.ref.threadId);
        }
        asked.set(hold.taskId, { generation: s.holds.generation(hold.taskId), links: new Set(found.map((l) => l.id)) });
        return found;
      } catch {
        return [];
      }
    });
    const ofHeld = new Set(held.map((l) => l.id));
    const beside = s.links.namingMachine(instanceId).filter((l) => !ofHeld.has(l.id));
    const besideIds = new Set(beside.map((l) => l.id));
    const links = [...held, ...beside];
    const sessions = links.flatMap((l) => (l.kind === "agent_session" ? [l] : []));
    const threads = links.flatMap((l) => (l.kind === "t3_thread" ? [l] : []));
    if (!sessions.length && !threads.length) return asked;
    const stillAsked = ({ id, taskId }: { id: string; taskId: string }) => {
      // Only that it wasn't unlinked meanwhile: `setSnapshot` refuses one that names another machine by now.
      if (besideIds.has(id)) return isLinked(id);
      return (
        asked.get(taskId)?.generation === services().holds.generation(taskId) &&
        services().holds.get(taskId)?.machineId === machineId
      );
    };
    const threadIds = [...new Set(threads.map((l) => l.ref.threadId))];
    /** Tasks with a thread its T3 Code couldn't be asked about: what is stored of it may be from before it worked. */
    const unread = new Set<string>();
    // What it answers is as of the ask, not of when it comes back: a run that ended meanwhile ended after it. One time
    // for every page, so that a thread is known to have been read as late as the session it speaks for (liveAgentLinks).
    const read = { readAt: s.links.readStamp(), machineId: instanceId };
    /** The links the machine answered for: what is stored of the others is from before this read. */
    const answered = new Set<string>();
    const failed = (link: TaskLink) => {
      if (!answered.has(link.id) && isLinked(link.id) && stillAsked(link)) s.links.readFailed(link.id, read);
    };
    try {
      // In pages of what one request takes, every one asked: a session not asked about can't be judged idle.
      const sessionPages = oneHarnessPerId(sessions).flatMap(inPages);
      const threadPages = inPages(threadIds);
      for (let at = 0; at < Math.max(sessionPages.length, threadPages.length); at++) {
        const page = { sessions: sessionPages[at] ?? [], threads: threadPages[at] ?? [] };
        const waiting = page.threads.filter((id) => reviewing.has(id));
        const body: LinkStatusRequest = {
          sessions: page.sessions.map((l) => l.ref),
          threads: page.threads,
          ...(waiting.length > 0 ? { reviewing: waiting } : {}),
        };
        const res = await deps.fleet.request(machineId, fleetLinkStatusPath, json(body));
        if (!res.ok) throw new Error(await refusal(res, name));
        const reply = LinkStatusReply.parse(await res.json());
        const sessionStatus = new Map(reply.sessions.map((r) => [r.sessionId.toLowerCase(), r.snapshot]));
        const threadStatus = new Map(reply.threads.map((r) => [r.threadId, r.snapshot]));
        for (const link of page.sessions) {
          const snapshot = sessionStatus.get(link.ref.sessionId.toLowerCase());
          // One it can't read is left out.
          if (!snapshot) failed(link);
          answered.add(link.id);
          if (snapshot && stillAsked(link)) s.links.setSnapshot(link.id, snapshot, read);
        }
        const inPage = new Set(page.threads);
        for (const link of threads) {
          if (!inPage.has(link.ref.threadId)) continue;
          if (reply.threadsUnread) {
            unread.add(link.taskId);
            failed(link);
            continue;
          }
          // Another T3 Code's thread, which may have the id of one here. A runner from before it said doesn't tell.
          if (reply.environmentId && link.ref.environmentId !== reply.environmentId) {
            failed(link);
            continue;
          }
          const snapshot = threadStatus.get(link.ref.threadId);
          // Left out by a T3 Code that was asked, it is gone there, and its last word stands. A runner that
          // doesn't name its T3 Code doesn't say either whether it could ask it.
          if (!snapshot && !reply.environmentId) failed(link);
          answered.add(link.id);
          if (snapshot && stillAsked(link)) s.links.setSnapshot(link.id, snapshot, read);
        }
      }
      // Only now: their sessions' statuses are stored all the same.
      for (const taskId of unread) asked.delete(taskId);
      return asked;
    } catch (error) {
      // One that went away keeps its last word, as a chat on a laptop that sleeps holds nothing back. One still
      // connected may have work it couldn't tell of.
      if (connectedTo(machineId)) for (const link of links) failed(link);
      log.warn(`[fleet] couldn't read what ${name}'s sessions are doing: ${messageOf(error)}`);
      return null;
    }
  }

  /**
   * Whether the task is held there as it was when its links were read, with no link there the read didn't ask about:
   * one added since (a session started meanwhile) has nothing to say it is idle, so the task isn't let go on that read.
   */
  const asRead = (read: ReadLinks, taskId: string, machineId: string): boolean => {
    const seen = read.get(taskId);
    if (!seen || seen.generation !== services().holds.generation(taskId)) return false;
    const { instanceId } = services().fleet.get(machineId);
    try {
      return services()
        .tasks.summary(taskId)
        .links.every((link) => linkMachineOf(link) !== instanceId || seen.links.has(link.id));
    } catch {
      return false;
    }
  };

  const isLinked = (linkId: string): boolean => {
    try {
      services().links.get(linkId);
      return true;
    } catch {
      return false;
    }
  };

  /** Whether the task is still on the board: an action that waited for it may have deleted it meanwhile. */
  const onBoard = (taskId: string): boolean => {
    try {
      services().tasks.summary(taskId);
      return true;
    } catch {
      return false;
    }
  };

  /**
   * Takes the task back: it no longer runs there, and its agents' calls came here all along (ADR 0042). `handBack`, for a
   * finished task, has the machine clean up its worktrees first, which it refuses (HandBackRefused) while something
   * works on the task there; otherwise the machine stops and pushes what it has (with its next read, when it is away).
   */
  const release = async (
    taskId: string,
    opts: { force?: boolean; handBack?: HandBackReason; read?: ReadLinks },
    actor: string,
  ): Promise<TaskDetail | null> => {
    const hold = services().holds.get(taskId);
    const task = services().tasks.summary(taskId);
    if (!hold) throw new AppError("VALIDATION", `${taskLabel(task)} isn't held by a machine`);
    const machine = services().fleet.get(hold.machineId);
    const generation = services().holds.generation(taskId);
    // Read before the machine is asked: a grant given since may be for a job that came after its answer.
    const granted = services().holds.grantedAt(taskId, machine.id);
    const kept = opts.handBack ? await cleanThere(task, machine.id) : null;
    // While the machine cleaned up, the task may have been reopened, taken back or moved: its answer releases nothing
    // then. Checked with nothing awaited before the release, and the hold again inside its write.
    if (opts.handBack && (!onBoard(taskId) || !handBackReason(services().tasks.summary(taskId)))) {
      throw new HandBackSuperseded(`${taskLabel(task)} was reopened while its machine cleaned up`);
    }
    if (opts.read && !asRead(opts.read, taskId, machine.id)) {
      throw new HandBackSuperseded(`${machine.name} started something on ${taskLabel(task)} while it cleaned up`);
    }
    const released = services().holds.unplace(
      taskId,
      actor,
      opts.handBack ? { handedBack: opts.handBack, kept } : opts.force ? { forced: true } : {},
      generation,
    );
    if (!released) throw new HandBackSuperseded(`${taskLabel(task)} changed hands while its machine answered`);
    // It let the task go itself: nothing waits for it to (ADR 0048).
    if (opts.handBack) services().holds.cleanedUp(taskId, machine.id, granted);
    logInfo(log, "fleet", `${taskLabel(task)} no longer runs on ${machine.name}`);
    if (!opts.handBack) void giveUpThere(machine.id, taskId);
    return onBoard(taskId) ? services().tasks.detail(taskId) : null;
  };

  /** Machines a hand-back pass is going for: one at a time. */
  const handingBack = new Set<string>();
  /** Per task, when the machine last refused to give it back, so a busy task isn't asked after every read. */
  const refusedAt = new Map<string, number>();
  /** The merged heads each open held task's machine has been told to clean for, so a merge is sent once. */
  const cleanedFor = new Map<string, string>();
  /** When a clean-up of merged work last failed, by task: it is asked again after HAND_BACK_RETRY_MS, not every pass. */
  const cleanFailedAt = new Map<string, { key: string; at: number }>();

  /** Whether something on the board's side still works on the task there, so it isn't asked for yet. */
  const stillWorking = (task: TaskSummary, machineId: string): boolean => {
    const s = services();
    // An agent's session or thread on the machine, as the machine last said.
    if (agentAtWorkOn(task, now().getTime())) return true;
    // A board run doing a job there, and one given up on while the machine was away that is still to be corrected
    // by how its job ended (reattach.ts): the task's state may change once it is.
    if (s.sail.runsForTask(task.id, 50).some((run) => !run.dryRun && SAIL_ACTIVE_STATUSES.includes(run.status)))
      return true;
    return s.sail.unreachableOn(machineId).some((run) => run.taskId === task.id);
  };

  /**
   * A task still open on its machine whose PR merged: the machine removes the worktrees whose work is in what merged, as
   * a hand-back would, while the task stays there. Its own sweep can't, having no copy of the task (ADR 0042). Once per
   * set of merged heads; a machine busy with the task is asked again with a later pass.
   */
  async function cleanMerged(task: TaskSummary, machineId: string, read: ReadLinks): Promise<void> {
    const heads = mergedHeadsOf(task.links);
    if (heads.length === 0) return;
    const key = `${machineId}:${[...heads].sort().join(",")}`;
    if (cleanedFor.get(task.id) === key || stillWorking(task, machineId)) return;
    if (!asRead(read, task.id, machineId)) return;
    const failed = cleanFailedAt.get(task.id);
    if (failed?.key === key && now().getTime() - failed.at < HAND_BACK_RETRY_MS) return;
    try {
      // The task is still open there: only what its merged PRs hold goes.
      const kept = await cleanThere(task, machineId, { onlyMerged: true });
      cleanedFor.set(task.id, key);
      cleanFailedAt.delete(task.id);
      logInfo(log, "fleet", `cleaned up ${taskLabel(task)}'s merged work there; kept ${kept.length} worktree(s)`);
    } catch (error) {
      cleanFailedAt.set(task.id, { key, at: now().getTime() });
      if (!(error instanceof HandBackRefused)) {
        log.warn(`[fleet] couldn't clean up ${taskLabel(task)}'s merged work there: ${messageOf(error)}`);
      }
    }
  }

  /** Takes a finished task back by itself, with its worktrees there cleaned up. */
  async function handBackOne(
    task: TaskSummary,
    machineId: string,
    reason: HandBackReason,
    read: ReadLinks,
  ): Promise<void> {
    try {
      await release(task.id, { handBack: reason, read }, HAND_BACK_ACTOR);
      refusedAt.delete(task.id);
    } catch (error) {
      if (error instanceof HandBackSuperseded) {
        logInfo(log, "fleet", `didn't take ${taskLabel(task)} back: ${error.message}`);
        return;
      }
      refusedAt.set(task.id, now().getTime());
      // Busy there, or not reached: a later pass tries again. Only a real failure is worth a line in the log.
      if (!(error instanceof HandBackRefused)) {
        log.warn(`[fleet] couldn't hand ${taskLabel(task)} back from its machine: ${messageOf(error)}`);
      }
      return;
    }
    logInfo(log, "fleet", `took ${taskLabel(task)} back by itself: ${reason}`);
  }

  async function handBackFinished(machineId: string): Promise<void> {
    if (handingBack.has(machineId)) return;
    handingBack.add(machineId);
    try {
      const s = services();
      if (!connectedTo(machineId)) return;
      // Tasks it lost while it was away, or that it didn't answer for: told now.
      // Not waited for: one that takes long (it pushes) doesn't hold up what this pass reads and judges.
      for (const taskId of s.holds.toGiveUp(machineId)) {
        const refused = giveUpRefusedAt.get(`${machineId}:${taskId}`);
        if (refused !== undefined && now().getTime() - refused < HAND_BACK_RETRY_MS) continue;
        void giveUpThere(machineId, taskId);
      }
      // What its sessions and threads are doing, which nothing else brings here: judged on below.
      const read = await readLinksThere(machineId);
      if (!read) return;
      const at = now().getTime();
      for (const hold of s.holds.forMachine(machineId)) {
        let task: TaskSummary;
        try {
          task = s.tasks.summary(hold.taskId);
        } catch {
          continue;
        }
        const reason = handBackReason(task);
        if (!reason) {
          await cleanMerged(task, machineId, read);
          continue;
        }
        const refused = refusedAt.get(task.id);
        if (refused !== undefined && at - refused < HAND_BACK_RETRY_MS) continue;
        if (stillWorking(task, machineId)) continue;
        // Placed, moved or given a link there since the read, or a thread of it unread: judged on the next one.
        if (!asRead(read, task.id, machineId)) continue;
        await handBackOne(task, machineId, reason, read);
      }
    } catch (error) {
      log.warn(`[fleet] couldn't hand finished tasks back: ${messageOf(error)}`);
    } finally {
      handingBack.delete(machineId);
    }
  }

  /**
   * The reassign (ADR 0042): the task runs on the other machine at once, and the old one is told to stop and push
   * what it had, which the Logbook then says. One that can't be reached now is told once it is (handBackFinished); until
   * then only a new pick on Any machine keeps off it.
   */
  async function moveTo(
    task: TaskSummary,
    from: { id: string; name: string },
    to: { id: string; name: string },
    actor: string,
  ): Promise<TaskDetail> {
    if (!connectedTo(to.id)) throw new AppError("CONFLICT", `${to.name} isn't connected`);
    place(task, to.id, actor, {}, from.id);
    logInfo(log, "fleet", `moved ${taskLabel(task)} from ${from.name} to ${to.name}`);
    // Away, it is told with its next read: until then the hold's loss keeps it out of the picks.
    await giveUpThere(from.id, task.id);
    return services().tasks.detail(task.id);
  }

  async function settleLosses(
    taskIds: readonly string[],
    withinMs: number,
  ): Promise<Array<{ taskId: string; machineId: string }>> {
    const pairs = taskIds.flatMap((taskId) =>
      services()
        .holds.stillToTell(taskId)
        .map((machineId) => ({ taskId, machineId })),
    );
    if (pairs.length === 0) return [];
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled(pairs.map(({ taskId, machineId }) => giveUpThere(machineId, taskId))),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, withinMs);
        timer.unref();
      }),
    ]);
    clearTimeout(timer);
    return pairs.filter(({ taskId, machineId }) => services().holds.loss(taskId, machineId) !== null);
  }

  async function reassign(taskId: string, machineId: string, actor: string): Promise<TaskDetail> {
    const task = services().tasks.summary(taskId);
    const label = taskLabel(task);
    const hold = services().holds.get(taskId);
    if (!hold) throw new AppError("VALIDATION", `${label} isn't held by a machine; hand it over instead`);
    services().approvals.assertMayReassign(taskId);
    const from = services().fleet.get(hold.machineId);
    const to = services().fleet.get(machineId);
    if (from.id === to.id) throw new AppError("VALIDATION", `${to.name} already has ${label}`);
    if (task.status === "done")
      throw new AppError("VALIDATION", `${label} is finished, so there is nothing to go on with`);
    if (handing.has(taskId)) {
      throw new AppError("CONFLICT", `${label} is already being handed over; try again once it has been`);
    }
    handing.add(taskId);
    try {
      return await moveTo(task, from, to, actor);
    } finally {
      handing.delete(taskId);
    }
  }

  async function stopHeld(taskId: string, fence?: number): Promise<StoppedWork | null> {
    const hold = services().holds.get(taskId);
    return hold ? stopOn(taskId, hold.machineId, fence) : null;
  }

  async function stopOn(taskId: string, machineId: string, fence?: number): Promise<StoppedWork> {
    const machine = services().fleet.get(machineId);
    let res: Response;
    try {
      // The machine has no copy of the task: it goes with the stop (ADR 0042). With the stop's fence count, so what was
      // sent before it and comes after is refused there.
      // Owed until it is kept: one that doesn't arrive goes with what the machine is told as it next connects.
      if (fence !== undefined) services().holds.stopOwed(taskId, machine.id, fence);
      const body: StopTaskBody = {
        carried: await carriedTo(taskId, machine.id),
        ...(fence !== undefined ? { fence } : {}),
      };
      res = await deps.fleet.request(machine.id, fleetTaskStopPath(taskId), json(body), { timeoutMs: STOP_TIMEOUT_MS });
    } catch (error) {
      throw new AppError("CONFLICT", `${machine.name} can't be reached, so nothing was stopped: ${messageOf(error)}`);
    }
    if (!res.ok) throw new AppError("CONFLICT", await refusal(res, machine.name));
    const stopped = StoppedWork.parse(await res.json());
    // It keeps the stop's count: what it was granted before the stop starts nothing there any more (ADR 0048).
    if (fence !== undefined) services().holds.acknowledged(taskId, machine.id, fence);
    return stopped;
  }

  return {
    reassign,
    settleLosses,
    stopHeld,
    stopOn,
    moveFrom,
    handingOver: (taskId) => handing.has(taskId),
    async handOver(taskId, machineId, actor, opts = {}) {
      const detail = handOverOne(taskId, machineId, actor, opts);
      logPlaced(detail, opts.forRun);
      return detail;
    },
    async pullBack(taskId, opts, actor) {
      const hold = services().holds.get(taskId);
      const task = services().tasks.summary(taskId);
      if (!hold) throw new AppError("VALIDATION", `${taskLabel(task)} isn't held by a machine`);
      const machine = services().fleet.get(hold.machineId);
      // A forced take-back is for a machine that can't be reached, where a run may hang for its whole grace period;
      // one that answers is asked to give the task back, so a run there is waited for either way.
      const going =
        opts.force && !connectedTo(machine.id)
          ? undefined
          : services()
              .sail.runsForTask(taskId, 20)
              .find((run) => !run.dryRun && (run.status === "running" || run.status === "queued"));
      if (going) {
        const title =
          services()
            .sail.automations()
            .find((a) => a.key === going.automation)?.title ?? "A run";
        const what =
          going.status === "queued"
            ? `is queued for ${taskLabel(task)}`
            : `is running on ${machine.name} for ${taskLabel(task)}`;
        throw new AppError("CONFLICT", `${title} ${what}. Pull it back once that finishes.`);
      }
      await release(taskId, opts, actor);
      if (!onBoard(taskId)) return null;
      services().tasks.setRunOn(taskId, RUN_HERE, actor, { afterStart: true });
      logInfo(log, "fleet", `pulled ${taskLabel(task)} back from ${machine.name} to run here`);
      return services().tasks.detail(taskId);
    },
    handBackFinished,
    release: (taskId, opts, actor) => release(taskId, opts, actor),
    pump,
    ask: (machineId, method, params, over) => answer(machineId, method, params, over),
    owed: (machineId) => {
      const s = services();
      const losses = s.holds.toGiveUp(machineId).flatMap((taskId) => {
        const loss = s.holds.loss(taskId, machineId);
        return loss ? [{ taskId, below: loss.seq }] : [];
      });
      // And every stop sent to it that it hasn't kept (it was away, or the answer was lost), whatever became of the
      // task's hold or runs since; and the last stop's count of a task it holds or runs a Sail run of, should one have
      // been sent before stops were written down. The machine keeps the highest count it is told, so one it had already
      // is no harm.
      const near = new Set([
        ...s.holds.forMachine(machineId).map((h) => h.taskId),
        ...s.sail.taskIdsRunningOn(machineId),
      ]);
      const stops = [
        ...s.holds.owedStops(machineId),
        ...[...near].flatMap((taskId) => {
          const below = s.holds.stoppedFence(taskId);
          return below > 0 ? [{ taskId, below }] : [];
        }),
      ];
      return [...losses, ...stops];
    },
    setToolCaller(call) {
      callTool = call;
    },
    setRunCaller(call) {
      callRun = call;
    },
    start() {
      if (started) return;
      started = true;
      deps.contact?.start();
      startLoops();
    },
    beforeReadOnly() {
      deps.contact?.saveUptime();
    },
    stop() {
      started = false;
      deps.contact?.stop();
    },
  };
}
