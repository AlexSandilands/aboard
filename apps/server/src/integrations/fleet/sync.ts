import type { RunCaller } from "../../mcp/sentRunTools.ts";
import {
  SAIL_ACTIVE_STATUSES,
  RUN_HERE,
  CleanedTask,
  fleetTaskCleanPath,
  type CarriedTask,
  type CarriedTaskBody,
  type CleanTaskRequest,
  type KeptWorktree,
  agentAtWorkOn,
  ApiErrorBody,
  CallToolParams,
  ChangesResponse,
  HeldEditResult,
  FLEET_CHANGES_PATH,
  FLEET_EDITS_PATH,
  FLEET_REPLIES_PATH,
  FLEET_REFERENCES_PATH,
  LogPosition,
  FLEET_TASKS_PATH,
  fleetTaskPath,
  fleetTaskCodePath,
  fleetTaskGiveUpPath,
  fleetLinkStatusPath,
  linkMachineOf,
  LinkStatusReply,
  type LinkStatusRequest,
  fleetTaskStopPath,
  GaveUp,
  GoAheadParams,
  AttachmentParams,
  FindTaskParams,
  type AttachmentReply,
  type FoundTaskReply,
  type GoAheadReply,
  linkBranches,
  StoppedWork,
  TaskCodeState,
  taskLabel,
  type HandoverFork,
  type MachineCapability,
  type BridgeReply,
  type BridgeRequest,
  type CallToolReply,
  type HandBackReason,
  type HeldEditRequest,
  type ReleaseQuery,
  type TaskDetail,
  type TaskSummary,
  isUnapproved,
} from "@repo/contracts";
import type { EventBus } from "../../bus.ts";
import { defaultBranchOf, mergedHeadsOf } from "../../sail/worktrees.ts";
import { AppError } from "../../errors.ts";
import type { ApplyResult } from "../../services/holds.ts";
import type { Services } from "../../services/types.ts";
import type { RunGit } from "../backup.ts";
import { taskBranches } from "../taskBranches.ts";
import { elapsed, logInfo, messageOf, type Logger } from "../util.ts";
import { carriedTask, repositoryOf } from "./repositoryOf.ts";
import type { MachineContact } from "./contact.ts";
import type { HeldFreshness } from "./freshness.ts";
import type { FleetIntegration } from "./index.ts";
import type { RemoteWork } from "./remoteWork.ts";

// A board's side of held tasks, live (docs/features/fleet.md#held-tasks): handing a task to a machine and
// taking it back, reading the machine's change log and applying it, sending the edits made here, and answering
// what the machine asks. What is stored is services/holds.

/** How long one read of a machine's log is held open while it has nothing to say. */
const POLL_WAIT_MS = 8_000;
/** On top of the wait: the request itself. */
const POLL_MARGIN_MS = 10_000;
/** A hand-over may clone the project's repository on the machine first. */
const HAND_OVER_TIMEOUT_MS = 35 * 60_000;
/** A hand-back removes the task's worktrees on the machine before it answers. */
const HAND_BACK_TIMEOUT_MS = 2 * 60_000;
const RETRY_MIN_MS = 2_000;
const RETRY_MAX_MS = 30_000;
/** How long the board's projects' repositories are remembered before `origin` is read again. */
const REMOTES_TTL_MS = 10 * 60_000;
/** Reads of the log after a release before giving up on seeing it. */
const RELEASE_READS = 5;
/** How long a finished task the machine wouldn't give back yet (still busy there) waits before it is asked again. */
export const HAND_BACK_RETRY_MS = 2 * 60_000;
/** Who takes a finished task back, in the Logbook. */
const HAND_BACK_ACTOR = "board";

/** A machine that won't give a finished task back yet: something still works on it there. */
class HandBackRefused extends Error {
  override name = "HandBackRefused";
}

/** Why a finished task comes back by itself, or null for one that isn't finished. */
function handBackReason(task: TaskSummary): HandBackReason | null {
  if (task.archivedAt !== null) return "archived";
  if (task.status !== "done") return null;
  return task.resolution === "wont_do" ? "wont_do" : "done";
}

/** How often the board asks which branch each task a machine holds is on (fleet.md#handover-branches). */
export const BRANCH_LOOK_MS = 3 * 60_000;
const STOP_TIMEOUT_MS = 60_000;
/** Stopping an agent and pushing what it left: git, over a machine's own connection. */
const GIVE_UP_TIMEOUT_MS = 5 * 60_000;

/** Runs one of this board's MCP tools for a machine that asked (a task it doesn't hold). */
export type CallTool = (params: CallToolParams, machineId: string) => Promise<CallToolReply>;

export interface FleetSyncDeps {
  services: () => Services;
  fleet: Pick<FleetIntegration, "request" | "list" | "can" | "clonesProjects" | "refresh" | "check" | "checkouts"> &
    Partial<Pick<FleetIntegration, "waitFor">>;
  /** What a machine needs before it works on a task: the board's settings, and the task's images. */
  work?: Pick<RemoteWork, "syncSettings" | "observeSettings" | "sendImages" | "fetchImages" | "unpushed">;
  /** Sends a machine the board's Sail when it changed, so it runs the tasks it holds by it. */
  sail?: {
    sync(machineId: string): Promise<void>;
    /** What the machine says it has of the board's Sail, read with its log. */
    observe(machineId: string, held: ChangesResponse["sail"]): void;
    /** The same, once its log has been applied to its end. */
    settled?(machineId: string, held: ChangesResponse["sail"]): void;
  };
  bus: EventBus;
  runGit: RunGit;
  /**
   * The machine a task not held yet would run on: its own choice, else its project's default, else this board
   * (null). Dependents of a flagged task handed to a machine that resolve to the same one go with it.
   */
  machineFor?: (taskId: string) => string | null;
  /** After each read of a machine's log, with what it applied; null when the machine couldn't be read. */
  afterRead?: (machineId: string, result: ApplyResult | null) => void;
  /** Notices the machines nothing is heard from (contact.ts), for as long as this runs. */
  contact?: Pick<MachineContact, "start" | "stop">;
  /** Told how each round ended, so what judges a held task waits for its log after a wake. */
  freshness?: HeldFreshness;
  /**
   * False on Cortex, whose machines keep no copies (ADR 0042): handing a task over records where it runs, taking it
   * back ends that, and a finished task's worktrees there are cleaned up. Nothing is replayed from the machine's log.
   */
  copies?: boolean;
  now?: () => Date;
  log?: Logger;
}

export interface HandOverOptions {
  forRun?: string;
  /**
   * Hands over this task only, not the tasks it blocks that would go with a flagged one: a hand-over at launch, which
   * may be undone if the launch fails, sends them once it hasn't (`handOverDependents`).
   */
  alone?: boolean;
  /** Called once the board holds the task, before anything else is awaited. */
  onHeld?: () => void;
  /**
   * Called once this hand-over is the only one of the task going on, before anything is awaited or sent; what it throws
   * refuses the hand-over. Any machine's pick is recorded here, so a start that loses the race to hand the task over
   * never writes over the pick of the one that won (ADR 0039).
   */
  owned?: () => void;
}

export interface FleetSync {
  /**
   * Hands a task to a connected machine, which then orders every change to it. A task flagged for Sail takes
   * the tasks it blocks (and theirs) that resolve to the same machine along, so the machine can start each when its
   * blockers finish while the board is off. Refused while a board Sail run on the task is going, except
   * `forRun`: the Start planned run doing this hand-over. `onHeld` runs in the same step that records the hold.
   */
  handOver(taskId: string, machineId: string, actor: string, opts?: HandOverOptions): Promise<TaskDetail>;
  /** Whether the task is being handed to a machine right now, from the call until the board holds it or it failed. */
  handingOver(taskId: string): boolean;
  /** What `handOver` sends along with a flagged task, for one handed over `alone`. Never throws. */
  handOverDependents(taskId: string, machineId: string, actor: string): Promise<void>;
  /**
   * Takes a task back. The machine gives it up and its last changes are applied first; with `force` the board
   * doesn't wait for a machine it can't reach, and what that machine changed since is lost.
   */
  release(taskId: string, opts: { force?: boolean }, actor: string): Promise<TaskDetail | null>;
  /**
   * Takes back, by itself, each finished task (Done, Won't do or archived) the machine holds and nothing works on
   * any more (fleet.md#handing-a-finished-task-back), and each with an archive, delete or move waiting for it
   * (fleet.md#archiving-deleting-and-moving-a-held-task), which it then carries out. Runs after a read of the
   * machine's log, never inside one; a call while one is going for the machine does nothing. Never throws.
   */
  handBackFinished(machineId: string): Promise<void>;
  /**
   * The user taking a started task back to this machine (fleet.md#pulling-a-task-back): refused (CONFLICT)
   * while a run for it is going there; otherwise the task is released (by force, when asked, for a machine that
   * can't be reached), set to run here from now on, and its branches fetched into the board's checkout. What waited for
   * it (an archive, delete or move) is then carried out; null when that deleted it.
   */
  pullBack(taskId: string, opts: { force?: boolean }, actor: string): Promise<TaskDetail | null>;
  /**
   * Moves a task from the machine holding it to another, on the user's word (fleet.md#reassigning-a-task). The new one
   * starts on a fresh branch from what the old one pushed. An old one that answers stops and pushes what it has left
   * first; one that doesn't is told when it is heard from again, and what it says of the task until then is refused and
   * written in the Logbook. When the new one can't take it, the task stays where it was.
   */
  reassign(taskId: string, machineId: string, actor: string): Promise<TaskDetail>;
  /**
   * Stops what works on a task on the machine holding it (fleet.md#stopping-a-running-task); null for a task the board
   * holds. The task stays there. Throws CONFLICT for a machine that can't be reached, or is too old for it.
   */
  stopHeld(taskId: string): Promise<StoppedWork | null>;
  /**
   * Hands a machine the started tasks its old install had, now that another has its place
   * (fleet.md#replacing-a-machine): each on a fork, once its project is set up there. Nothing starts on one by itself.
   * Asked whenever the machine is reached, so one that can't go yet goes later, after a restart too. Never throws.
   */
  handOverReplaced(machineId: string): Promise<void>;
  /** Asks a machine which branch each unfinished task it holds is on, for a reassign while it is away. Never throws. */
  readBranches(machineId: string): Promise<void>;
  /**
   * One round with a machine: sends the edits waiting for it, reads its log (holding the read open up to `wait`
   * ms), applies it and answers what it asked. Throws when the machine can't be reached.
   */
  pump(machineId: string, opts?: { wait?: number }): Promise<ApplyResult>;
  /** Sends a machine's waiting edits now, without waiting for the next round. Never throws. */
  flush(machineId: string): void;
  /**
   * Answers what a machine asked over its connection (ADR 0042), as its poll's questions are answered: the result, or a
   * throw with why not.
   */
  ask(machineId: string, method: string, params: unknown): Promise<unknown>;
  /** How a machine's tool calls are run; set once the app that serves them exists. */
  setToolCaller(call: CallTool): void;
  /** How what a run sent to a machine asks is answered, on a cloud server; set as `setToolCaller`. */
  setRunCaller(call: RunCaller): void;
  start(): void;
  stop(): void;
}

export function createFleetSync(deps: FleetSyncDeps): FleetSync {
  const log = deps.log ?? console;
  const now = deps.now ?? (() => new Date());
  const services = () => deps.services();
  let callTool: CallTool | null = null;
  let callRun: RunCaller | null = null;
  let started = false;
  /** Tasks being handed over: the machine has them before the board has recorded it. */
  const handing = new Set<string>();
  /**
   * Tasks on their way to a machine, each with the end of its hand-over. What any machine logs of one waits for it
   * (`round`): the new one may log it before the board has the hold, and what one that is losing it still says would
   * change the task under the hand-over.
   */
  const arriving = new Map<string, Promise<void>>();
  /** Tasks whose machine is being told that it keeps them after all. */
  const keeping = new Map<string, Promise<void>>();
  /** One sender per machine, so edits arrive in the order they were made. */
  const sending = new Map<string, Promise<void>>();
  const loops = new Set<string>();
  let remotes: { at: number; byRemote: Map<string, string> } | null = null;
  /**
   * Per machine, the references and epics it was last sent, as text, so they go only when they change; with the
   * version it ran, since an older one ignores the epics and needs them again once it is updated.
   */
  const sentReferences = new Map<string, string>();
  /** Tasks machines are being told they lost, as `machine:task`, each with its answer still to come. */
  const givingUp = new Map<string, Promise<boolean>>();
  /** When a machine last refused a give-up on Cortex, by `machine:task`: the read pass asks again after HAND_BACK_RETRY_MS. */
  const giveUpRefusedAt = new Map<string, number>();
  /** Per machine, when its tasks' branches were last read. */
  const branchesRead = new Map<string, number>();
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

  /** This board's project for each repository, for tasks made on a machine in a project the board didn't name. */
  const projectsByRemote = async (): Promise<Map<string, string>> => {
    if (remotes && now().getTime() - remotes.at < REMOTES_TTL_MS) return remotes.byRemote;
    const byRemote = new Map<string, string>();
    for (const project of services().projects.list()) {
      const found = await repositoryOf(project, deps.runGit);
      if (found && !byRemote.has(found.remote)) byRemote.set(found.remote, project.id);
    }
    remotes = { at: now().getTime(), byRemote };
    return byRemote;
  };

  async function sendEdits(machineId: string): Promise<void> {
    for (const edit of services().holds.pendingEdits(machineId)) {
      const approval = services().approvals.toMachine(edit.taskId);
      const request: HeldEditRequest = {
        id: edit.id,
        taskId: edit.taskId,
        op: edit.op,
        args: edit.args,
        ids: edit.ids,
        references: edit.references,
        // As it stands now: a later edit may have cancelled it already.
        ...(approval !== undefined ? { approval } : {}),
      };
      const res = await deps.fleet.request(machineId, FLEET_EDITS_PATH, json(request));
      const parsed = res.ok ? HeldEditResult.safeParse(await res.json().catch(() => null)) : null;
      if (parsed?.success) services().holds.settleEdit(edit.id, parsed.data);
      // The runner failed, and may not next time: the edit stays queued, in front of the later ones.
      else if (res.status >= 500 || res.ok) throw new Error(`The machine couldn't take an edit (${res.status})`);
      else {
        // A runner that can read the request gives its verdict even on an edit it can't make sense of, with the
        // state logged. This one answered without one (a version from before edits): refused, not retried forever.
        const error = await refusal(res, "The machine");
        services().holds.settleEdit(edit.id, { applied: false, error, head: 0 });
      }
    }
  }

  /** Runs `sendEdits` after whatever is already being sent to the machine. */
  const sendInOrder = (machineId: string): Promise<void> => {
    const next = (sending.get(machineId) ?? Promise.resolve()).catch(() => {}).then(() => sendEdits(machineId));
    sending.set(machineId, next);
    void next
      .finally(() => {
        if (sending.get(machineId) === next) sending.delete(machineId);
      })
      .catch(() => {});
    return next;
  };

  /** The answer to what a machine asked, over the poll or its connection. */
  async function replyTo(machineId: string, request: BridgeRequest): Promise<BridgeReply> {
    let reply: BridgeReply;
    try {
      if (request.method === "allocateNumber") {
        reply = { id: request.id, ok: true, result: { number: services().holds.allocateNumber() } };
      } else if (request.method === "goAhead") {
        // Given or refused in one write: never both a go-ahead and a pick of another machine (ADR 0039).
        const { taskId } = GoAheadParams.parse(request.params);
        const said = services().machinePicks.goAhead(taskId, machineId);
        const result: GoAheadReply = said.given ? { given: true } : { given: false, why: said.why };
        reply = { id: request.id, ok: true, result };
      } else if (request.method === "callTool") {
        if (!callTool) throw new Error("This board can't run tools for a machine yet");
        reply = { id: request.id, ok: true, result: await callTool(CallToolParams.parse(request.params), machineId) };
      } else if (request.method === "attachment" && deps.copies === false) {
        // An image of a task, for an agent on a machine that keeps no copies (ADR 0042) to open as a file there.
        const { id } = AttachmentParams.parse(request.params);
        const { attachment, bytes } = services().attachments.read(id);
        const result: AttachmentReply = {
          filename: attachment.filename,
          mime: attachment.mime,
          data: bytes.toString("base64"),
        };
        reply = { id: request.id, ok: true, result };
      } else if (request.method === "findTask" && deps.copies === false) {
        const { ref } = FindTaskParams.parse(request.params);
        let found: FoundTaskReply = null;
        try {
          const task = services().tasks.summary(services().tasks.resolveId(ref));
          found = { id: task.id, title: task.title, label: taskLabel(task) };
        } catch {
          // Names no task on this board.
        }
        reply = { id: request.id, ok: true, result: found };
      } else if (callRun && (request.method === "callRunTool" || request.method === "findRunPr")) {
        reply = { id: request.id, ok: true, result: await callRun(request.method, request.params, machineId) };
      } else {
        // A newer runner asking for something this board doesn't know: it falls back as if the board were away.
        reply = { id: request.id, ok: false, error: `This board doesn't know "${request.method}"` };
      }
    } catch (error) {
      reply = { id: request.id, ok: false, error: messageOf(error) };
    }
    return reply;
  }

  async function answer(machineId: string, request: BridgeRequest): Promise<void> {
    await deps.fleet.request(machineId, FLEET_REPLIES_PATH, json(await replyTo(machineId, request)));
  }

  /**
   * Sends the machine the tasks its held ones point at when they changed here: a blocker the board holds that
   * finished is what lets the machine's Sail start what it blocked, the board away or not afterwards.
   */
  async function syncReferences(machineId: string): Promise<void> {
    if (deps.copies === false) return;
    const body = JSON.stringify(services().holds.referencesFor(machineId));
    const { version, instanceId } = services().fleet.get(machineId);
    const text = `${instanceId}\n${version ?? ""}\n${body}`;
    if (sentReferences.get(machineId) === text) return;
    const res = await deps.fleet.request(machineId, FLEET_REFERENCES_PATH, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body,
    });
    // A machine from before this (a 404) refreshes them only at hand-over and with edits, as it did.
    if (res.ok || res.status === 404) sentReferences.set(machineId, text);
  }

  async function pump(machineId: string, opts: { wait?: number } = {}): Promise<ApplyResult> {
    const startedAt = now();
    let result: ApplyResult | null = null;
    try {
      result = await round(machineId, opts);
      // An entry the board can't read holds replay where it is: the rest is as current as it will get for now.
      deps.freshness?.round(machineId, startedAt, result.more && !result.error ? "behind" : "caught_up");
      return result;
    } catch (error) {
      deps.freshness?.round(machineId, startedAt, "unreachable");
      throw error;
    } finally {
      deps.afterRead?.(machineId, result);
    }
  }

  async function round(machineId: string, opts: { wait?: number }): Promise<ApplyResult> {
    // Sent when they changed since the last round: rules run on the machine by them (whether a move opens a review).
    await deps.work?.syncSettings(machineId).catch(() => {});
    await deps.sail?.sync(machineId).catch(() => {});
    await sendInOrder(machineId);
    await syncReferences(machineId).catch(() => {});
    const position = services().holds.position(machineId);
    const { instanceId } = services().fleet.get(machineId);
    const wait = opts.wait ?? 0;
    const query = new URLSearchParams({
      after: String(position.appliedLogId),
      wait: String(wait),
      prefix: position.prefix,
      counter: String(position.counter),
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
    const madeThere = changes.entries.some((entry) => entry.kind === "created");
    const byRemote = madeThere ? await projectsByRemote() : undefined;
    // Last before they are applied, and looked at again after each wait: another may have started meanwhile.
    const onItsWay = () => changes.entries.map(({ taskId }) => arriving.get(taskId)).find(Boolean);
    for (let on = onItsWay(); on; on = onItsWay()) await on;
    // Another install has the machine's place since this was asked: the answer is the old one's.
    if (services().fleet.get(machineId).instanceId !== instanceId) {
      throw new AppError("CONFLICT", "The machine was replaced while its log was read");
    }
    const result = services().holds.apply(machineId, changes, byRemote);
    // Said once per entry: the loop comes back to it until the board can read it.
    if (result.error && unreadable.get(machineId) !== result.appliedLogId) {
      unreadable.set(machineId, result.appliedLogId);
      log.warn(`[fleet] ${services().fleet.get(machineId).name}'s log: ${result.error}`);
    }
    if (!result.error) unreadable.delete(machineId);
    if (!result.error && !result.more) deps.sail?.settled?.(machineId, changes.sail);
    // Images the machine attached to what changed: copied back beside the read, which doesn't wait for them.
    void deps.work?.fetchImages(machineId, [...new Set(changes.entries.map((entry) => entry.taskId))]);
    for (const taskId of result.stray) {
      if (handing.has(taskId)) continue;
      // Held there, not handed over from here. One it lost while it was away it gives up, which takes a while, so the
      // log is read on meanwhile; any other copy it just drops.
      if (services().holds.lost(taskId, machineId)) void giveUp(machineId, taskId);
      else await deps.fleet.request(machineId, fleetTaskPath(taskId), { method: "DELETE" }).catch(() => {});
    }
    // Told to give one up for a reassign that didn't come about, and never told it keeps it: nothing would start there.
    for (const taskId of changes.leaving ?? []) {
      if (!handing.has(taskId) && services().holds.get(taskId)?.machineId === machineId) await keep(machineId, taskId);
    }
    for (const request of changes.requests) {
      const answered = answer(machineId, request).catch((error: unknown) => {
        log.warn(`[fleet] couldn't answer a machine's request: ${messageOf(error)}`);
      });
      // A run's tool may ask the machine something itself (a message to a thread there), which can take a while: the
      // log is read on meanwhile.
      if (request.method !== "callRunTool") await answered;
    }
    return result;
  }

  /**
   * Tells a machine it lost a task: it stops what works on it and pushes what it has left, which the Logbook then says,
   * and drops its copy. One from before that just drops it. False when it couldn't be reached: the next read of its log
   * still names the task, and it is told again.
   */
  function giveUp(machineId: string, taskId: string): Promise<boolean> {
    const key = `${machineId}:${taskId}`;
    const going = givingUp.get(key);
    if (going) return going;
    const next = (async () => {
      const { name } = services().fleet.get(machineId);
      try {
        const res = await deps.fleet.request(machineId, fleetTaskGiveUpPath(taskId), json({}), {
          timeoutMs: GIVE_UP_TIMEOUT_MS,
        });
        if (res.ok) services().holds.gaveUp(taskId, machineId, GaveUp.parse(await res.json()));
        // 404: it doesn't have the task, or not this call. Anything else is tried again, with its copy kept.
        else if (res.status !== 404) throw new Error(await refusal(res, name));
        const dropped = await deps.fleet.request(machineId, fleetTaskPath(taskId), { method: "DELETE" });
        if (!dropped.ok) throw new Error(await refusal(dropped, name));
        logInfo(log, "fleet", `${name} gave up a task it had lost`);
        return true;
      } catch (error) {
        logInfo(log, "fleet", `${name} hasn't given up a task it lost yet: ${messageOf(error)}`);
        return false;
      } finally {
        givingUp.delete(key);
      }
    })();
    givingUp.set(key, next);
    return next;
  }

  /** Tells a machine that a task it was to give up stays with it. One that can't be told is with a next read of its log. */
  function keep(machineId: string, taskId: string): Promise<void> {
    const next = (async () => {
      try {
        await deps.fleet.request(machineId, fleetTaskGiveUpPath(taskId), { method: "DELETE" });
      } catch {
        // Not reached: its log still names the task as leaving.
      } finally {
        keeping.delete(taskId);
      }
    })();
    keeping.set(taskId, next);
    return next;
  }

  /** Reads a machine's log until nothing is left to read of it. */
  async function catchUp(machineId: string): Promise<void> {
    let result = await pump(machineId);
    while (result.more && !result.error) result = await pump(machineId);
  }

  /** A task the machine still has to give up is taken there again once it has, when it can be asked now. */
  async function settleLoss(taskId: string, machineId: string): Promise<void> {
    if (!services().holds.lost(taskId, machineId) || !connectedTo(machineId)) return;
    if (await giveUp(machineId, taskId)) await catchUp(machineId).catch(() => {});
  }

  const connectedTo = (machineId: string): boolean =>
    deps.fleet.list().machines.find((m) => m.id === machineId)?.connection === "connected";

  /** What a machine can do, asked now when it hasn't been heard from since the board started. */
  const canNow = async (machineId: string, capability: MachineCapability): Promise<boolean | null> => {
    if (deps.fleet.can(machineId, capability) === null) await deps.fleet.refresh(machineId);
    return deps.fleet.can(machineId, capability);
  };

  /**
   * What the new machine starts from: the branches the work may be on, and the open pull requests that come from them.
   * `report` is what the old machine said as it let go, when it could be asked; `since`, when it lost a task the board
   * has had since: what was worked on here after that goes on from what it left.
   */
  async function forkOf(
    task: TaskSummary,
    from: string,
    { report = null, since = null }: { report?: GaveUp | null; since?: string | null } = {},
  ): Promise<HandoverFork> {
    const repository = await repositoryOf(services().projects.get(task.projectId), deps.runGit);
    // A pull request in another repository has its branch there: there is nothing of it to fork.
    const links = task.links.filter(
      (link) =>
        link.kind !== "pr" ||
        !link.ref ||
        !repository ||
        `${link.ref.host}/${link.ref.repo}`.toLowerCase() === repository.remote.toLowerCase(),
    );
    const pullRequests = links.flatMap((link) =>
      link.kind === "pr" &&
      link.snapshot?.headRef &&
      !link.snapshot.isCrossRepository &&
      (link.snapshot.state === "open" || link.snapshot.state === "draft")
        ? [{ linkId: link.id, url: link.url, branch: link.snapshot.headRef }]
        : [],
    );
    const { holds } = services();
    const linked = linkBranches(links, { exclude: [task.integrationBranch], working: task.workingBranch });
    const active = linked.filter((b) => !b.inactive);
    const over = new Set(linked.filter((b) => b.inactive).map((b) => b.name));
    // As the board last saw them, which may be from before their pull request merged.
    const seen = [
      holds.get(task.id)?.branch,
      ...holds.unforked(task.id).map((lost) => lost.branch),
      holds.replaced(task.id)?.branch,
    ].filter((name): name is string => !!name);
    const worked = [...(report?.branches ?? []), ...seen.filter((name) => !over.has(name))];
    const named = active.map((b) => b.name);
    // An open pull request's, or the fresh branch of an earlier hand-over: what the task's work is meant to go to.
    const heads = active
      .filter((b) => b.sources.some((s) => !s.inactive && (s.kind === "pr" || s.kind === "handover")))
      .map((b) => b.name);
    const here = since === null ? [] : await branchesHere({ ...task, links: links.filter((l) => l.createdAt > since) });
    const retired = new Set(task.workingBranch?.retired ?? []);
    const branches = [
      ...here,
      ...worked.filter((name) => heads.includes(name)),
      ...heads,
      ...worked,
      ...named,
      // Last, not left out: work may have gone on there after the merge.
      ...seen,
    ].filter((name) => !retired.has(name) && name !== task.integrationBranch);
    return { from, branches: [...new Set(branches)], pullRequests, mergedHeads: mergedHeadsOf(links) };
  }

  /** The branches the task's links name on this computer, the one to go on from first. */
  async function branchesHere(task: TaskSummary): Promise<string[]> {
    const root = services().projects.get(task.projectId).workspaceRoot;
    const defaultBranch = root ? await defaultBranchOf(deps.runGit, root).catch(() => null) : null;
    const found = await taskBranches({ task, root, defaultBranch, runGit: deps.runGit });
    return found.filter((b) => !b.inactive && b.name !== task.workingBranch?.name).map((b) => b.name);
  }

  /** Refuses a machine that can't start from a fork: it would go on on the branch another may still push to. */
  async function assertTakesForks(machine: { id: string; name: string }): Promise<void> {
    const can = await canNow(machine.id, "reassign");
    if (can) return;
    throw new AppError(
      "CONFLICT",
      can === null
        ? `${machine.name} hasn't answered yet; try again once it's connected`
        : `${machine.name} runs a version that can't take over another machine's task; update it first`,
    );
  }

  /**
   * The fork for a task the board holds that a machine lost and hasn't given up yet (it was taken back without it, or the
   * machine's install was replaced): that one may still push to the branch. Null when none is left once those that can be
   * asked have let go.
   */
  async function forkFromLost(task: TaskSummary, machine: { id: string; name: string }): Promise<HandoverFork | null> {
    for (const { machineId } of services().holds.unforked(task.id)) await settleLoss(task.id, machineId);
    const [lost] = services().holds.unforked(task.id);
    const replaced = services().holds.replaced(task.id);
    const losses = [
      ...(lost ? [{ machineId: lost.machineId, at: lost.lostAt }] : []),
      ...(replaced ? [{ machineId: replaced.machineId, at: replaced.replacedAt }] : []),
    ];
    const latest = losses.toSorted((a, b) => b.at.localeCompare(a.at))[0];
    if (!latest) return null;
    await assertTakesForks(machine);
    return forkOf(services().tasks.summary(task.id), services().fleet.get(latest.machineId).name, { since: latest.at });
  }

  /** What follows a hand-over and must not undo it: the task's images, and a word on work the machine can't see. */
  async function afterHandOver(taskId: string, machineId: string, machineName: string): Promise<void> {
    // Each on its own: an image that couldn't be sent says nothing about the warning.
    try {
      const warning = await deps.work?.unpushed(taskId, machineName);
      // A note, so the agent on the machine reads it too.
      if (warning) services().tasks.addNote(taskId, warning, "board");
    } catch (error) {
      log.warn(`[fleet] after handing over to ${machineName}: ${messageOf(error)}`);
    }
    // All of them: the machine dropped whatever it had of the task when it last gave it back.
    await deps.work?.sendImages(taskId, machineId, { again: true });
  }

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms).unref();
    });

  /** Reads one machine's log for as long as the board runs and still knows the machine. */
  async function loop(machineId: string): Promise<void> {
    let delay = RETRY_MIN_MS;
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
          const result = await pump(machineId, { wait: POLL_WAIT_MS });
          // An entry this board can't read stays where it is, and the runner answers at once while it does: wait
          // as for a machine that can't be reached, rather than ask again straight away.
          if (result.error) throw new Error(result.error);
          delay = RETRY_MIN_MS;
          if (down) {
            const failures = down.failures;
            logInfo(
              log,
              "fleet",
              `reading ${name()}'s log again after ${elapsed(now().getTime() - down.since)} (${failures} failed round${failures === 1 ? "" : "s"})`,
            );
            down = null;
          }
          // After the read, not inside it: a hand-back's release reads the log itself. Not awaited, so the loop
          // goes on reading while it does; a pass already going for the machine makes this one do nothing.
          if (!result.more) {
            // A hold the read ended (the machine gave a task back, or lost it with its database): what waited for it
            // is due. After every read, not only one that applied entries: the hold may have ended in an earlier
            // chunk, or with none applied. Cheap when nothing waits.
            settleDue();
            void handBackFinished(machineId);
            void readBranches(machineId);
          }
        } catch (error) {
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

  /**
   * After a flagged task went to a machine: what it blocks, and so on down, that resolves to the same machine goes
   * too. A task that resolves elsewhere (the board) stays and waits there; what it blocks isn't followed through it.
   */
  async function handOverDependents(taskId: string, machineId: string, actor: string): Promise<void> {
    const seen = new Set([taskId]);
    const queue = [taskId];
    while (queue.length > 0) {
      const id = queue.shift()!;
      let blocks: readonly { id: string }[];
      try {
        blocks = services().tasks.summary(id).blocks;
      } catch {
        continue;
      }
      for (const { id: depId } of blocks) {
        if (seen.has(depId)) continue;
        seen.add(depId);
        let dep: TaskSummary;
        try {
          dep = services().tasks.summary(depId);
        } catch {
          continue;
        }
        if (dep.kind === "epic" || dep.manual || dep.archivedAt !== null || dep.status === "done") continue;
        if (dep.hold) {
          // Already there: what it blocks may still have to follow.
          if (dep.hold.machineId === machineId) queue.push(dep.id);
          continue;
        }
        if ((deps.machineFor?.(dep.id) ?? null) !== machineId) continue;
        // It stays here until the user approves it, as it would without the task that blocks it.
        if (isUnapproved(dep)) continue;
        try {
          await handOverOne(dep.id, machineId, actor);
          queue.push(dep.id);
        } catch (error) {
          log.warn(`[fleet] couldn't hand ${taskLabel(dep)} over with what blocks it: ${messageOf(error)}`);
        }
      }
    }
  }

  async function handOverOne(
    taskId: string,
    machineId: string,
    actor: string,
    opts: HandOverOptions = {},
  ): Promise<TaskDetail> {
    const task = services().tasks.summary(taskId);
    // Two at once would both reach the machine, and the one that loses would have it give up the copy the board holds.
    if (handing.has(taskId)) {
      throw new AppError("CONFLICT", `${taskLabel(task)} is already being handed over; try again once it has been`);
    }
    handing.add(taskId);
    try {
      opts.owned?.();
      return deps.copies === false
        ? place(task, machineId, actor, opts)
        : await handOverNow(task, machineId, actor, opts);
    } finally {
      handing.delete(taskId);
    }
  }

  /**
   * Refuses a runner from before ADR 0019, which would clone the project by itself, into a folder the user never chose.
   * A board's own runner still does, and says so by updating with its app.
   */
  async function assertChoosesFolders(
    machine: { id: string; name: string },
    projectTitle: string,
    remote: string | null,
  ): Promise<void> {
    if (!remote) return;
    // Not heard from since the board started (Sail starting a task right after a restart): asked now, not guessed.
    const checkouts = await canNow(machine.id, "checkouts");
    if (checkouts === null) {
      throw new AppError("CONFLICT", `${machine.name} hasn't answered yet; try again once it's connected`);
    }
    if (!checkouts && !deps.fleet.clonesProjects(machine.id)) {
      throw new AppError(
        "CONFLICT",
        `${machine.name} runs a version that clones projects by itself; update it first, then choose ${projectTitle}'s folder there`,
      );
    }
  }

  async function handOverNow(
    task: TaskSummary,
    machineId: string,
    actor: string,
    opts: HandOverOptions,
    /** The machine it is taken over from, which keeps the hold until this one has the task. */
    takeOver?: { machineId: string; fork: HandoverFork },
  ): Promise<TaskDetail> {
    const taskId = task.id;
    const project = services().projects.get(task.projectId);
    const machine = services().fleet.get(machineId);
    // Switched off for this board, it takes nothing new from it (ADR 0038).
    if (deps.fleet.list().machines.find((m) => m.id === machineId)?.worksHere === false) {
      throw new AppError(
        "CONFLICT",
        `${machine.name} doesn't work for this board. Switch it on for this board in its card under Fleet to hand it tasks.`,
      );
    }
    await settleLoss(taskId, machineId);
    const fork = takeOver?.fork ?? (await forkFromLost(task, machine));
    const repository = await repositoryOf(project, deps.runGit);
    const from = takeOver ? { from: takeOver.machineId } : {};
    let settled!: () => void;
    // From before the task is read, so what is sent is what the board still has when the machine has answered.
    arriving.set(taskId, new Promise((resolve) => (settled = resolve)));
    const arrived = () => {
      arriving.delete(taskId);
      settled();
    };
    try {
      const request = services().holds.prepare(taskId, machineId, repository, {
        ...(opts.forRun ? { forRun: opts.forRun } : {}),
        ...from,
        ...(fork ? { fork } : {}),
      });
      await assertChoosesFolders(machine, project.title, request.project.remote);
      await deps.work?.syncSettings(machineId);
      // Its Sail runs the task by the board's switches from the moment it has it.
      await deps.sail?.sync(machineId).catch(() => {});
      const res = await deps.fleet.request(machineId, FLEET_TASKS_PATH, json(request), {
        timeoutMs: HAND_OVER_TIMEOUT_MS,
      });
      if (!res.ok) throw new AppError("CONFLICT", await refusal(res, machine.name));
      try {
        const { head } = LogPosition.parse(await res.json());
        const detail = services().holds.confirm(taskId, machineId, request.state, head, actor, {
          ...from,
          forked: fork !== null,
        });
        arrived();
        logInfo(
          log,
          "fleet",
          `handed ${taskLabel(task)} to ${machine.name}${opts.forRun ? " for a run" : ""} (its log at ${head})`,
        );
        try {
          opts.onHeld?.();
        } catch (error) {
          log.warn(`[fleet] after handing ${taskLabel(task)} over: ${messageOf(error)}`);
        }
        await afterHandOver(taskId, machine.id, machine.name);
        if (!fork) return detail;
        // The branch it made is in its log: whoever starts a session there now is given it.
        await catchUp(machineId).catch(() => {});
        return services().tasks.detail(taskId);
      } catch (error) {
        // The machine has a copy the board won't follow: it gives it up again.
        await deps.fleet.request(machineId, fleetTaskPath(taskId), { method: "DELETE" }).catch(() => {});
        throw error;
      }
    } catch (error) {
      logInfo(log, "fleet", `couldn't hand ${taskLabel(task)} to ${machine.name}: ${messageOf(error)}`);
      throw error;
    } finally {
      arrived();
    }
  }

  /** Cortex's hand-over (ADR 0042): the task runs on the machine from now on, and nothing is sent it. */
  function place(
    task: TaskSummary,
    machineId: string,
    actor: string,
    opts: HandOverOptions,
    from?: string,
  ): TaskDetail {
    const machine = services().fleet.get(machineId);
    // Switched off for this board, it takes nothing new from it (ADR 0038).
    if (deps.fleet.list().machines.find((m) => m.id === machineId)?.worksHere === false) {
      throw new AppError(
        "CONFLICT",
        `${machine.name} doesn't work for this board. Switch it on for this board in its card under Fleet to give it tasks.`,
      );
    }
    // What the user must do comes first: approving the task, as a hand-over says (holds.place checks it again).
    if (!from) services().approvals.assertApproved(task.id);
    // Nothing would start there meanwhile, and the task is free to go elsewhere until it is.
    if (!connectedTo(machineId)) throw new AppError("CONFLICT", `${machine.name} isn't connected`);
    // Nor in a project the machine has no folder for: the user chooses it there first (ADR 0019).
    const project = services().projects.get(task.projectId);
    const wait = deps.fleet.waitFor?.(machineId, project);
    if (wait?.reason === "not-set-up") {
      throw new AppError(
        "CONFLICT",
        `${wait.detail}: choose its folder there under Settings › Fleet › ${machine.name} › Projects`,
      );
    }
    const detail = services().holds.place(task.id, machineId, actor, {
      ...(opts.forRun ? { forRun: opts.forRun } : {}),
      ...(from ? { from } : {}),
    });
    logInfo(log, "fleet", `${taskLabel(task)} runs on ${machine.name}${opts.forRun ? " for a run" : ""}`);
    try {
      opts.onHeld?.();
    } catch (error) {
      log.warn(`[fleet] after setting ${taskLabel(task)} to run on ${machine.name}: ${messageOf(error)}`);
    }
    return detail;
  }

  /** The task as it goes to the machine it runs on, with work for it (ADR 0042). */
  const carriedTo = async (taskId: string, machineId: string): Promise<CarriedTask> => {
    const task = services().tasks.summary(taskId);
    return carriedTask(task, services().projects.get(task.projectId), machineId, deps.runGit);
  };

  /**
   * Cortex telling a machine it has done with a task there (ADR 0042): it removes the worktrees it made for it that hold
   * nothing to lose, and answers the ones it kept. Throws when the machine can't be reached or is busy with the task.
   */
  async function cleanThere(task: TaskSummary, machineId: string): Promise<KeptWorktree[]> {
    const machine = services().fleet.get(machineId);
    // Cortex has no worktrees of its own: a run's is the machine's. The machine keeps only those under its own folder.
    const worktrees = services()
      .sail.runsForTask(task.id, 50)
      .flatMap((run) => (run.worktreePath ? [run.worktreePath] : []));
    const body: CleanTaskRequest = {
      carried: await carriedTo(task.id, machineId),
      mergedHeads: mergedHeadsOf(task.links),
      worktrees: [...new Set(worktrees)],
    };
    const res = await deps.fleet.request(machineId, fleetTaskCleanPath(task.id), json(body), {
      timeoutMs: HAND_BACK_TIMEOUT_MS,
    });
    if (res.status === 409) throw new HandBackRefused(await refusal(res, machine.name));
    if (!res.ok) throw new AppError("CONFLICT", await refusal(res, machine.name));
    return CleanedTask.parse(await res.json()).kept;
  }

  /**
   * Cortex telling a machine it no longer has a task (ADR 0042): it stops what works on it there and pushes what it
   * can, and its report goes in the Logbook. Then its worktrees for the task that hold nothing to lose are removed.
   * True once it has answered; a machine away or busy is asked again with its next read (handBackFinished).
   */
  function giveUpThere(machineId: string, taskId: string): Promise<boolean> {
    const key = `${machineId}:${taskId}`;
    const going = givingUp.get(key);
    if (going) return going;
    const next = (async () => {
      const { name } = services().fleet.get(machineId);
      try {
        if (!connectedTo(machineId)) return false;
        if (!onBoard(taskId)) {
          // Deleted since: there is nothing to carry, and nothing on the board for its work to go to.
          services().holds.gaveUp(taskId, machineId, {
            id: `gone:${taskId}`,
            stopped: [],
            left: [],
            pushed: [],
            branches: [],
            kept: [],
          });
          return true;
        }
        const res = await deps.fleet.request(
          machineId,
          fleetTaskGiveUpPath(taskId),
          json({ carried: await carriedTo(taskId, machineId) } satisfies CarriedTaskBody),
          { timeoutMs: GIVE_UP_TIMEOUT_MS },
        );
        if (!res.ok) {
          // It answered, and would likely answer the same: asked again after a while, not on every read.
          giveUpRefusedAt.set(key, now().getTime());
          throw new Error(await refusal(res, name));
        }
        services().holds.gaveUp(taskId, machineId, GaveUp.parse(await res.json()));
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
        giveUpRefusedAt.delete(key);
        return true;
      } catch (error) {
        log.warn(`[fleet] ${name} couldn't stop and push a task it no longer has: ${messageOf(error)}`);
        return false;
      } finally {
        givingUp.delete(key);
      }
    })();
    givingUp.set(key, next);
    return next;
  }

  /**
   * On Cortex: asks the machine how the sessions and threads it started for the tasks it holds are doing, and stores
   * each answer on its link (ADR 0042). With no copy there, nothing else brings their status back, and whether a
   * finished task may be let go is judged on it. False when the machine couldn't be asked: nothing is judged then.
   */
  async function readLinksThere(machineId: string): Promise<boolean> {
    const s = services();
    const { instanceId, name } = s.fleet.get(machineId);
    const links = s.holds.forMachine(machineId).flatMap((hold) => {
      try {
        return s.tasks.summary(hold.taskId).links.filter((link) => linkMachineOf(link) === instanceId);
      } catch {
        return [];
      }
    });
    const sessions = links.flatMap((l) => (l.kind === "agent_session" ? [l] : []));
    const threads = links.flatMap((l) => (l.kind === "t3_thread" ? [l] : []));
    if (!sessions.length && !threads.length) return true;
    try {
      const body: LinkStatusRequest = {
        sessions: sessions.slice(0, 500).map((l) => l.ref),
        threads: [...new Set(threads.map((l) => l.ref.threadId))].slice(0, 500),
      };
      const res = await deps.fleet.request(machineId, fleetLinkStatusPath, json(body));
      if (!res.ok) throw new Error(await refusal(res, name));
      const reply = LinkStatusReply.parse(await res.json());
      const sessionStatus = new Map(reply.sessions.map((r) => [r.sessionId.toLowerCase(), r.snapshot]));
      const threadStatus = new Map(reply.threads.map((r) => [r.threadId, r.snapshot]));
      for (const link of sessions) {
        const snapshot = sessionStatus.get(link.ref.sessionId.toLowerCase());
        if (snapshot) s.links.setSnapshot(link.id, snapshot);
      }
      for (const link of threads) {
        const snapshot = threadStatus.get(link.ref.threadId);
        if (snapshot) s.links.setSnapshot(link.id, snapshot);
      }
      return true;
    } catch (error) {
      log.warn(`[fleet] couldn't read what ${name}'s sessions are doing: ${messageOf(error)}`);
      return false;
    }
  }

  /** Whether the task is still on the board: an action that waited for it may have deleted it meanwhile. */
  const onBoard = (taskId: string): boolean => {
    try {
      services().tasks.summary(taskId);
      return true;
    } catch {
      return false;
    }
  };

  /** Carries out what waited for tasks no longer held. Never throws: the rows stay for the next read. */
  const settleDue = (): void => {
    try {
      services().heldIntents.applyDue();
    } catch (error) {
      log.warn(`[fleet] couldn't carry out what waited for a task given back: ${messageOf(error)}`);
    }
  };

  /** Carries out what waited for tasks no longer held; the task's detail after, or null when that deleted it. */
  const settleIntents = (taskId: string): TaskDetail | null => {
    services().heldIntents.applyDue();
    return onBoard(taskId) ? services().tasks.detail(taskId) : null;
  };

  /**
   * Takes the task back. `ifIdle` asks the machine to give it back only while nothing works on it there (a refusal is
   * HandBackRefused, for a later pass); `handBack` also has it clean up the task's worktrees, for a finished task.
   * What waits for the task isn't carried out here: the caller does that once it has done its own part.
   */
  const release = async (
    taskId: string,
    opts: { force?: boolean; ifIdle?: boolean; handBack?: { reason: HandBackReason; mergedHeads: readonly string[] } },
    actor: string,
  ): Promise<TaskDetail | null> => {
    const hold = services().holds.get(taskId);
    const task = services().tasks.summary(taskId);
    if (!hold) throw new AppError("VALIDATION", `${taskLabel(task)} isn't held by a machine`);
    const machine = services().fleet.get(hold.machineId);
    if (deps.copies === false) {
      // No copy to give back (ADR 0042): it no longer runs there, and its agents' calls came here all along.
      const kept = opts.handBack ? await cleanThere(task, machine.id) : null;
      services().holds.unplace(
        taskId,
        actor,
        opts.handBack ? { handedBack: opts.handBack.reason, kept } : opts.force ? { forced: true } : {},
      );
      logInfo(log, "fleet", `${taskLabel(task)} no longer runs on ${machine.name}`);
      // Taken back: what still works on it there stops and pushes (with its next read, when it is away).
      if (!opts.handBack) void giveUpThere(machine.id, taskId);
      return onBoard(taskId) ? services().tasks.detail(taskId) : null;
    }
    if (opts.force) {
      services().holds.forceRelease(taskId, actor);
      const told = await giveUp(machine.id, taskId);
      logInfo(
        log,
        "fleet",
        `took ${taskLabel(task)} back from ${machine.name} by force (${told ? "it gave its copy up" : "not reached; it gives its copy up when it is"})`,
      );
      return onBoard(taskId) ? services().tasks.detail(taskId) : null;
    }
    try {
      // Edits made here go first, so they are in what the machine gives back.
      await sendInOrder(machine.id);
      const { handBack } = opts;
      const query: ReleaseQuery = handBack
        ? {
            ifIdle: "1",
            handBack: handBack.reason,
            ...(handBack.mergedHeads.length > 0 ? { mergedHeads: handBack.mergedHeads.join(",") } : {}),
          }
        : opts.ifIdle
          ? { ifIdle: "1" }
          : {};
      const search = new URLSearchParams(query).toString();
      const res = await deps.fleet.request(
        machine.id,
        `${fleetTaskPath(taskId)}${search ? `?${search}` : ""}`,
        { method: "DELETE" },
        // Cleaning up the task's worktrees runs git there before it answers.
        opts.handBack ? { timeoutMs: HAND_BACK_TIMEOUT_MS } : undefined,
      );
      if (!res.ok) {
        const message = await refusal(res, machine.name);
        // Still busy there: not a failure to report, the task waits for a later pass.
        if ((opts.handBack || opts.ifIdle) && res.status === 409) throw new HandBackRefused(message);
        throw new AppError("CONFLICT", message);
      }
      // The release is the log's last entry: every read that leaves more to read doesn't count.
      for (let read = 0; read < RELEASE_READS && services().holds.get(taskId); read++) {
        let result = await pump(machine.id);
        while (result.more && !result.error) result = await pump(machine.id);
      }
    } catch (error) {
      if (error instanceof HandBackRefused) throw error;
      logInfo(log, "fleet", `couldn't take ${taskLabel(task)} back from ${machine.name}: ${messageOf(error)}`);
      throw new AppError(
        "CONFLICT",
        `${taskLabel(task)} couldn't be taken back from ${machine.name}: ${messageOf(error)} ` +
          "Taking it back by force doesn't wait for the machine: what it did since it was last reached is written in the Logbook once it answers again.",
      );
    }
    if (services().holds.get(taskId)) {
      logInfo(log, "fleet", `${machine.name} hasn't given ${taskLabel(task)} back after ${RELEASE_READS} reads`);
      throw new AppError("CONFLICT", `${machine.name} hasn't given ${taskLabel(task)} back yet; try again`);
    }
    logInfo(log, "fleet", `took ${taskLabel(task)} back from ${machine.name}`);
    return onBoard(taskId) ? services().tasks.detail(taskId) : null;
  };

  /** What the machine pushed, so the task's branch is here to carry on from. Not fatal: a fetch can be done later. */
  async function fetchBranches(task: TaskSummary): Promise<void> {
    const root = services().projects.get(task.projectId).workspaceRoot;
    if (!root) return;
    const fetched = await deps.runGit(["fetch", "origin", "--prune"], root).catch((error: unknown) => ({
      code: 1,
      stdout: "",
      stderr: messageOf(error),
    }));
    if (fetched.code !== 0) log.warn(`Couldn't fetch ${root} after taking ${taskLabel(task)} back: ${fetched.stderr}`);
  }

  /** Machines whose replaced install's tasks are being handed over now. */
  const resuming = new Set<string>();
  /** Per task of those, when its hand-over last failed. */
  const resumeFailedAt = new Map<string, number>();
  /** Machines a hand-back pass is going for: one at a time, since a release reads the log itself. */
  const handingBack = new Set<string>();
  /** Per task, when the machine last refused to give it back, so a busy task isn't asked after every read. */
  const refusedAt = new Map<string, number>();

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
   * Takes a task back by itself: a finished one (`reason`) with its worktrees cleaned up, or one with an action waiting
   * for it (`reason` null), which is then carried out.
   */
  async function handBackOne(task: TaskSummary, machineId: string, reason: HandBackReason | null): Promise<void> {
    // What the task's merged PRs ended at, as the board polled them: the machine drops a worktree whose work is in one.
    const mergedHeads = mergedHeadsOf(task.links);
    try {
      await release(task.id, reason ? { handBack: { reason, mergedHeads } } : { ifIdle: true }, HAND_BACK_ACTOR);
      refusedAt.delete(task.id);
    } catch (error) {
      refusedAt.set(task.id, now().getTime());
      // Busy there, or not reached: a later pass tries again. Only a real failure is worth a line in the log.
      if (!(error instanceof HandBackRefused)) {
        log.warn(`[fleet] couldn't hand ${taskLabel(task)} back from its machine: ${messageOf(error)}`);
      }
      return;
    }
    logInfo(log, "fleet", `took ${taskLabel(task)} back by itself: ${reason ?? "an action waited for it"}`);
    await fetchBranches(task);
    settleIntents(task.id);
  }

  async function handBackFinished(machineId: string): Promise<void> {
    if (handingBack.has(machineId)) return;
    handingBack.add(machineId);
    try {
      const s = services();
      // A machine from before hand-backs can't say whether the task is busy there: the user pulls it back. Cortex's
      // machines keep no copies, and Cortex has the task as it is (ADR 0042).
      if (deps.copies !== false && deps.fleet.can(machineId, "releaseIfIdle") !== true) return;
      const connected = deps.fleet.list().machines.find((m) => m.id === machineId)?.connection === "connected";
      if (!connected) return;
      // What is judged is the board's copy of each task: only once the machine's log has been read through since a wake.
      if (deps.copies !== false && deps.freshness && !deps.freshness.settled(machineId)) return;
      if (deps.copies === false) {
        // Tasks it lost while it was away, or that it didn't answer for: told now.
        // Not waited for: one that takes long (it pushes) doesn't hold up what this pass reads and judges.
        for (const taskId of s.holds.toGiveUp(machineId)) {
          const refused = giveUpRefusedAt.get(`${machineId}:${taskId}`);
          if (refused !== undefined && now().getTime() - refused < HAND_BACK_RETRY_MS) continue;
          void giveUpThere(machineId, taskId);
        }
        // What its sessions and threads are doing, which nothing else brings here: judged on below.
        if (!(await readLinksThere(machineId))) return;
      }
      const at = now().getTime();
      const holds = s.holds.forMachine(machineId);
      const waiting = s.heldIntents.waitingFor(holds.map((h) => h.taskId));
      for (const hold of holds) {
        let task: TaskSummary;
        try {
          task = s.tasks.summary(hold.taskId);
        } catch {
          continue;
        }
        const reason = handBackReason(task);
        if (!reason && !waiting.has(task.id)) continue;
        const refused = refusedAt.get(task.id);
        if (refused !== undefined && at - refused < HAND_BACK_RETRY_MS) continue;
        if (stillWorking(task, machineId)) continue;
        await handBackOne(task, machineId, reason);
      }
    } catch (error) {
      log.warn(`[fleet] couldn't hand finished tasks back: ${messageOf(error)}`);
    } finally {
      handingBack.delete(machineId);
    }
  }

  async function handOverReplaced(machineId: string): Promise<void> {
    // Cortex's tasks stay where they run when a machine's install is replaced: nothing was kept there to lose.
    if (deps.copies === false || resuming.has(machineId)) return;
    resuming.add(machineId);
    try {
      for (const { taskId } of services().holds.replacedOn(machineId)) {
        // In the trash, where a restore brings it back with what is kept here.
        if (!onBoard(taskId)) continue;
        const task = services().tasks.summary(taskId);
        // Taken elsewhere, finished or put back since: whoever goes on with it starts from the fork all the same.
        const goesOn = task.status === "in_progress" || task.status === "review";
        if (!goesOn || task.hold || task.archivedAt !== null || task.manual || isUnapproved(task)) continue;
        const project = services().projects.get(task.projectId);
        if ((task.runOn ?? project.runOn) !== machineId || !connectedTo(machineId)) continue;
        // The user went on with it here meanwhile: it goes once that agent has stopped.
        if (agentAtWorkOn(task, now().getTime(), null)) continue;
        const failed = resumeFailedAt.get(taskId);
        if (failed !== undefined && now().getTime() - failed < HAND_BACK_RETRY_MS) continue;
        // Until the user has chosen its folder there, it waits here.
        const setUp = deps.fleet.checkouts(machineId)?.some((c) => c.projectId === project.id && c.state === "ready");
        if (!setUp && !deps.fleet.clonesProjects(machineId) && (await repositoryOf(project, deps.runGit))) continue;
        try {
          await handOverOne(taskId, machineId, HAND_BACK_ACTOR);
          resumeFailedAt.delete(taskId);
        } catch {
          // Said in the log by the hand-over itself.
          resumeFailedAt.set(taskId, now().getTime());
        }
      }
    } catch (error) {
      log.warn(`[fleet] couldn't hand over what a replaced machine had: ${messageOf(error)}`);
    } finally {
      resuming.delete(machineId);
    }
  }

  async function readBranches(machineId: string): Promise<void> {
    const at = now().getTime();
    const last = branchesRead.get(machineId);
    // A reassign on Cortex has the old machine push before the task moves (ADR 0042): no branch to guess at.
    if (deps.copies === false || (last !== undefined && at - last < BRANCH_LOOK_MS)) return;
    if (deps.fleet.can(machineId, "codeState") !== true) return;
    branchesRead.set(machineId, at);
    for (const hold of services().holds.forMachine(machineId)) {
      try {
        if (services().tasks.summary(hold.taskId).status === "done") continue;
        const res = await deps.fleet.request(machineId, fleetTaskCodePath(hold.taskId));
        if (!res.ok) continue;
        const { branch } = TaskCodeState.parse(await res.json());
        // None on origin now says nothing of the one seen before: it may have been read while origin was away.
        if (branch) services().holds.seenOnBranch(hold.taskId, machineId, branch);
      } catch {
        // Not reached, or gone meanwhile: the next look tries again.
      }
    }
  }

  /**
   * Cortex's reassign (ADR 0042): the task runs on the other machine at once, and the old one is told to stop and push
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
      if (deps.copies === false) return await moveTo(task, from, to, actor);
      // Everything that would refuse the new machine, before the old one is made to stop.
      if (!connectedTo(to.id)) throw new AppError("CONFLICT", `${to.name} isn't connected`);
      await assertTakesForks(to);
      await settleLoss(taskId, to.id);
      services().holds.prepare(taskId, to.id, null, { from: from.id });
      const asked = connectedTo(from.id) && (await canNow(from.id, "reassign")) === true;
      await keeping.get(taskId);
      const report = asked ? await stopForReassign(task, from) : null;
      try {
        const current = services().tasks.summary(taskId);
        const fork = await forkOf(current, from.name, { report });
        const detail = await handOverNow(current, to.id, actor, {}, { machineId: from.id, fork });
        logInfo(log, "fleet", `reassigned ${label} from ${from.name} to ${to.name}`);
        // Told now when it is there; else with the next read of its log.
        void giveUp(from.id, taskId);
        return detail;
      } catch (error) {
        if (!asked || services().holds.get(taskId)?.machineId !== from.id) throw error;
        await keep(from.id, taskId);
        throw stoppedFor(taskId, from, report, error);
      }
    } finally {
      handing.delete(taskId);
    }
  }

  /**
   * The task stays on `from` after all, where `report` is already done: that goes in the Logbook, and the error says so
   * when an agent was stopped, as nothing starts it again.
   */
  function stoppedFor(
    taskId: string,
    from: { id: string; name: string },
    report: GaveUp | null,
    error: unknown,
  ): unknown {
    if (!report) return error;
    services().holds.gaveUp(taskId, from.id, report);
    if (report.stopped.length === 0 || !(error instanceof AppError)) return error;
    return new AppError(
      error.code,
      `${error.message.replace(/[.\s]+$/, "")}. The task stays on ${from.name}, where work on it was stopped: start it again there`,
    );
  }

  /** Has a machine that answers stop and push before the task leaves it, and takes in its last changes. Null for none. */
  async function stopForReassign(task: TaskSummary, from: { id: string; name: string }): Promise<GaveUp | null> {
    let report: GaveUp | null = null;
    try {
      await sendInOrder(from.id);
      const res = await deps.fleet.request(from.id, fleetTaskGiveUpPath(task.id), json({}), {
        timeoutMs: GIVE_UP_TIMEOUT_MS,
      });
      if (!res.ok && res.status !== 404) throw new Error(await refusal(res, from.name));
      if (res.ok) report = GaveUp.parse(await res.json());
      await catchUp(from.id);
      return report;
    } catch (error) {
      // It went away in the middle: the task leaves it as it would a machine that was away all along. Asked now, as a
      // failed request doesn't end the connection and the next check of it may be half a minute off.
      await deps.fleet.check(from.id).catch(() => {});
      if (!connectedTo(from.id)) return report;
      await keep(from.id, task.id);
      const refused = new AppError(
        "CONFLICT",
        `${from.name} couldn't let go of ${taskLabel(task)}: ${messageOf(error)}`,
      );
      throw stoppedFor(task.id, from, report, refused);
    }
  }

  async function stopHeld(taskId: string): Promise<StoppedWork | null> {
    const hold = services().holds.get(taskId);
    if (!hold) return null;
    const machine = services().fleet.get(hold.machineId);
    let res: Response;
    try {
      // Cortex's machines have no copy of the task: it goes with the stop (ADR 0042).
      const body: CarriedTaskBody = deps.copies === false ? { carried: await carriedTo(taskId, machine.id) } : {};
      res = await deps.fleet.request(machine.id, fleetTaskStopPath(taskId), json(body), { timeoutMs: STOP_TIMEOUT_MS });
    } catch (error) {
      throw new AppError("CONFLICT", `${machine.name} can't be reached, so nothing was stopped: ${messageOf(error)}`);
    }
    if (!res.ok) throw new AppError("CONFLICT", await refusal(res, machine.name));
    return StoppedWork.parse(await res.json());
  }

  return {
    reassign,
    stopHeld,
    readBranches,
    handOverReplaced,
    handingOver: (taskId) => handing.has(taskId),

    async handOver(taskId, machineId, actor, opts = {}) {
      const detail = await handOverOne(taskId, machineId, actor, opts);
      if (detail.sail === true && !opts.alone) await handOverDependents(taskId, machineId, actor);
      return detail;
    },

    async handOverDependents(taskId, machineId, actor) {
      try {
        if (services().tasks.summary(taskId).sail === true) await handOverDependents(taskId, machineId, actor);
      } catch (error) {
        log.warn(`[fleet] couldn't hand over what ${taskId} blocks: ${messageOf(error)}`);
      }
    },

    async pullBack(taskId, opts, actor) {
      const hold = services().holds.get(taskId);
      const task = services().tasks.summary(taskId);
      if (!hold) throw new AppError("VALIDATION", `${taskLabel(task)} isn't held by a machine`);
      const machine = services().fleet.get(hold.machineId);
      // A forced take-back is for a machine that can't be reached, where a run may hang for its whole grace period;
      // one that answers is asked to give the task back, so a run there is waited for either way.
      const reachable = deps.fleet.list().machines.find((m) => m.id === machine.id)?.connection === "connected";
      const going =
        opts.force && !reachable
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
      // The log's own read may have carried out a delete waiting for it already.
      if (onBoard(taskId)) services().tasks.setRunOn(taskId, RUN_HERE, actor, { afterStart: true });
      logInfo(log, "fleet", `pulled ${taskLabel(task)} back from ${machine.name} to run here`);
      await fetchBranches(task);
      return settleIntents(taskId);
    },

    handBackFinished,

    async release(taskId, opts, actor) {
      await release(taskId, opts, actor);
      return settleIntents(taskId);
    },

    pump,

    flush(machineId) {
      sendInOrder(machineId).catch(() => {
        // Not reachable now: the edits wait, and go with the next round.
      });
    },

    async ask(machineId, method, params) {
      const reply = await replyTo(machineId, { id: "connection", method, params });
      if (!reply.ok) throw new Error(reply.error ?? "The board refused");
      return reply.result;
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
      // A board stopped between a release and carrying out what waited for it does that now.
      settleDue();
      deps.contact?.start();
      startLoops();
    },

    stop() {
      started = false;
      deps.contact?.stop();
    },
  };
}
