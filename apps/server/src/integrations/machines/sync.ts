import {
  AUTOPILOT_ACTIVE_STATUSES,
  RUN_HERE,
  agentAtWorkOn,
  ApiErrorBody,
  CallToolParams,
  ChangesResponse,
  HeldEditResult,
  MACHINE_CHANGES_PATH,
  MACHINE_EDITS_PATH,
  MACHINE_REPLIES_PATH,
  MACHINE_REFERENCES_PATH,
  LogPosition,
  MACHINE_TASKS_PATH,
  machineTaskPath,
  taskLabel,
  type BridgeReply,
  type BridgeRequest,
  type CallToolReply,
  type HandBackReason,
  type HeldEditRequest,
  type ReleaseQuery,
  type TaskDetail,
  type TaskSummary,
} from "@repo/contracts";
import type { EventBus } from "../../bus.ts";
import { mergedHeadsOf } from "../../autopilot/worktrees.ts";
import { AppError } from "../../errors.ts";
import type { ApplyResult } from "../../services/holds.ts";
import type { Services } from "../../services/types.ts";
import type { RunGit } from "../backup.ts";
import { elapsed, logInfo, messageOf, type Logger } from "../util.ts";
import { remoteIdentity } from "./checkouts.ts";
import type { HeldFreshness } from "./freshness.ts";
import type { MachinesIntegration } from "./index.ts";
import type { RemoteWork } from "./remoteWork.ts";

// A board's side of held tasks, live (docs/features/remote-machines.md#held-tasks): handing a task to a machine and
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
/** Who takes a finished task back, in the activity log. */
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

/** Runs one of this board's MCP tools for a machine that asked (a task it doesn't hold). */
export type CallTool = (params: CallToolParams) => Promise<CallToolReply>;

export interface MachineSyncDeps {
  services: () => Services;
  machines: Pick<MachinesIntegration, "request" | "list" | "can" | "updatesWithApp" | "refresh">;
  /** What a machine needs before it works on a task: the board's settings, and the task's images. */
  work?: Pick<RemoteWork, "syncSettings" | "observeSettings" | "sendImages" | "fetchImages" | "unpushed">;
  /** Sends a machine the board's Autopilot when it changed, so it runs the tasks it holds by it. */
  autopilot?: {
    sync(machineId: string): Promise<void>;
    /** What the machine says it has of the board's Autopilot, read with its log. */
    observe(machineId: string, held: ChangesResponse["autopilot"]): void;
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
  /** Told how each round ended, so what judges a held task waits for its log after a wake. */
  freshness?: HeldFreshness;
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
}

export interface MachineSync {
  /**
   * Hands a task to a connected machine, which then orders every change to it. A task flagged for Autopilot takes
   * the tasks it blocks (and theirs) that resolve to the same machine along, so the machine can start each when its
   * blockers finish while the board is off. Refused while a board Autopilot run on the task is going, except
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
   * any more (remote-machines.md#handing-a-finished-task-back), and each with an archive, delete or move waiting for it
   * (remote-machines.md#archiving-deleting-and-moving-a-held-task), which it then carries out. Runs after a read of the
   * machine's log, never inside one; a call while one is going for the machine does nothing. Never throws.
   */
  handBackFinished(machineId: string): Promise<void>;
  /**
   * The user taking a started task back to this machine (remote-machines.md#pulling-a-task-back): refused (CONFLICT)
   * while a run for it is going there; otherwise the task is released (by force, when asked, for a machine that
   * can't be reached), set to run here from now on, and its branches fetched into the board's checkout. What waited for
   * it (an archive, delete or move) is then carried out; null when that deleted it.
   */
  pullBack(taskId: string, opts: { force?: boolean }, actor: string): Promise<TaskDetail | null>;
  /**
   * One round with a machine: sends the edits waiting for it, reads its log (holding the read open up to `wait`
   * ms), applies it and answers what it asked. Throws when the machine can't be reached.
   */
  pump(machineId: string, opts?: { wait?: number }): Promise<ApplyResult>;
  /** Sends a machine's waiting edits now, without waiting for the next round. Never throws. */
  flush(machineId: string): void;
  /** How a machine's tool calls are run; set once the app that serves them exists. */
  setToolCaller(call: CallTool): void;
  start(): void;
  stop(): void;
}

export function createMachineSync(deps: MachineSyncDeps): MachineSync {
  const log = deps.log ?? console;
  const now = deps.now ?? (() => new Date());
  const services = () => deps.services();
  let callTool: CallTool | null = null;
  let started = false;
  /** Tasks being handed over: the machine has them before the board has recorded it. */
  const handing = new Set<string>();
  /** One sender per machine, so edits arrive in the order they were made. */
  const sending = new Map<string, Promise<void>>();
  const loops = new Set<string>();
  let remotes: { at: number; byRemote: Map<string, string> } | null = null;
  /** Per machine, the references it was last sent, as text, so they go only when they change. */
  const sentReferences = new Map<string, string>();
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

  /** The repository a folder's `origin` names, or null without one. */
  const remoteOf = async (workspaceRoot: string | null): Promise<{ remote: string; remoteUrl: string } | null> => {
    if (!workspaceRoot) return null;
    const result = await deps.runGit(["remote", "get-url", "origin"], workspaceRoot).catch(() => null);
    const remoteUrl = result?.code === 0 ? result.stdout.trim() : "";
    const remote = remoteUrl ? remoteIdentity(remoteUrl) : null;
    return remote ? { remote, remoteUrl } : null;
  };

  /** This board's project for each repository, for tasks made on a machine in a project the board didn't name. */
  const projectsByRemote = async (): Promise<Map<string, string>> => {
    if (remotes && now().getTime() - remotes.at < REMOTES_TTL_MS) return remotes.byRemote;
    const byRemote = new Map<string, string>();
    for (const project of services().projects.list()) {
      const found = await remoteOf(project.workspaceRoot);
      if (found && !byRemote.has(found.remote)) byRemote.set(found.remote, project.id);
    }
    remotes = { at: now().getTime(), byRemote };
    return byRemote;
  };

  async function sendEdits(machineId: string): Promise<void> {
    for (const edit of services().holds.pendingEdits(machineId)) {
      const request: HeldEditRequest = {
        id: edit.id,
        taskId: edit.taskId,
        op: edit.op,
        args: edit.args,
        ids: edit.ids,
        references: edit.references,
      };
      const res = await deps.machines.request(machineId, MACHINE_EDITS_PATH, json(request));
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

  async function answer(machineId: string, request: BridgeRequest): Promise<void> {
    let reply: BridgeReply;
    try {
      if (request.method === "allocateNumber") {
        reply = { id: request.id, ok: true, result: { number: services().holds.allocateNumber() } };
      } else if (request.method === "callTool") {
        if (!callTool) throw new Error("This board can't run tools for a machine yet");
        reply = { id: request.id, ok: true, result: await callTool(CallToolParams.parse(request.params)) };
      } else {
        // A newer runner asking for something this board doesn't know: it falls back as if the board were away.
        reply = { id: request.id, ok: false, error: `This board doesn't know "${request.method}"` };
      }
    } catch (error) {
      reply = { id: request.id, ok: false, error: messageOf(error) };
    }
    await deps.machines.request(machineId, MACHINE_REPLIES_PATH, json(reply));
  }

  /**
   * Sends the machine the tasks its held ones point at when they changed here: a blocker the board holds that
   * finished is what lets the machine's Autopilot start what it blocked, the board away or not afterwards.
   */
  async function syncReferences(machineId: string): Promise<void> {
    const references = services().holds.referencesFor(machineId);
    const text = JSON.stringify(references);
    if (sentReferences.get(machineId) === text) return;
    const res = await deps.machines.request(machineId, MACHINE_REFERENCES_PATH, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ references }),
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
    await deps.autopilot?.sync(machineId).catch(() => {});
    await sendInOrder(machineId);
    await syncReferences(machineId).catch(() => {});
    const position = services().holds.position(machineId);
    const wait = opts.wait ?? 0;
    const query = new URLSearchParams({
      after: String(position.appliedLogId),
      wait: String(wait),
      prefix: position.prefix,
      counter: String(position.counter),
      ...(position.epoch ? { epoch: position.epoch } : {}),
    });
    const res = await deps.machines.request(machineId, `${MACHINE_CHANGES_PATH}?${query.toString()}`, undefined, {
      timeoutMs: wait + POLL_MARGIN_MS,
    });
    if (!res.ok) throw new AppError("CONFLICT", await refusal(res, services().machines.get(machineId).name));
    const changes = ChangesResponse.parse(await res.json());
    deps.autopilot?.observe(machineId, changes.autopilot);
    // The next round sends the settings again if the machine has lost them.
    deps.work?.observeSettings(machineId, changes.settingsRevision);
    const madeThere = changes.entries.some((entry) => entry.kind === "created");
    const result = services().holds.apply(machineId, changes, madeThere ? await projectsByRemote() : undefined);
    // Said once per entry: the loop comes back to it until the board can read it.
    if (result.error && unreadable.get(machineId) !== result.appliedLogId) {
      unreadable.set(machineId, result.appliedLogId);
      log.warn(`[machines] ${services().machines.get(machineId).name}'s log: ${result.error}`);
    }
    if (!result.error) unreadable.delete(machineId);
    // Images the machine attached to what changed: copied back beside the read, which doesn't wait for them.
    void deps.work?.fetchImages(machineId, [...new Set(changes.entries.map((entry) => entry.taskId))]);
    for (const taskId of result.stray) {
      if (handing.has(taskId)) continue;
      // Held there, not handed over from here (taken back by force while it was away): it drops its copy.
      await deps.machines.request(machineId, machineTaskPath(taskId), { method: "DELETE" }).catch(() => {});
    }
    for (const request of changes.requests) {
      await answer(machineId, request).catch((error: unknown) => {
        log.warn(`[machines] couldn't answer a machine's request: ${messageOf(error)}`);
      });
    }
    return result;
  }

  /** What follows a hand-over and must not undo it: the task's images, and a word on work the machine can't see. */
  async function afterHandOver(taskId: string, machineId: string, machineName: string): Promise<void> {
    // Each on its own: an image that couldn't be sent says nothing about the warning.
    try {
      const warning = await deps.work?.unpushed(taskId, machineName);
      // A note, so the agent on the machine reads it too.
      if (warning) services().tasks.addNote(taskId, warning, "board");
    } catch (error) {
      log.warn(`[machines] after handing over to ${machineName}: ${messageOf(error)}`);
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
          .machines.list()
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
              "machines",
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
          }
        } catch (error) {
          if (down) down.failures++;
          else {
            down = { since: now().getTime(), failures: 1 };
            logInfo(log, "machines", `can't read ${name()}'s log, retrying with backoff: ${messageOf(error)}`);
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
    for (const machine of services().machines.list()) {
      if (loops.has(machine.id)) continue;
      loops.add(machine.id);
      void loop(machine.id);
    }
  };

  // A machine connected after the board started gets its loop then.
  deps.bus.subscribe((event) => {
    if (event.type === "machines.changed") startLoops();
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
        try {
          await handOverOne(dep.id, machineId, actor);
          queue.push(dep.id);
        } catch (error) {
          log.warn(`[machines] couldn't hand ${taskLabel(dep)} over with what blocks it: ${messageOf(error)}`);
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
      return await handOverNow(task, machineId, actor, opts);
    } finally {
      handing.delete(taskId);
    }
  }

  async function handOverNow(
    task: TaskSummary,
    machineId: string,
    actor: string,
    opts: HandOverOptions,
  ): Promise<TaskDetail> {
    const taskId = task.id;
    const project = services().projects.get(task.projectId);
    const machine = services().machines.get(machineId);
    const request = services().holds.prepare(
      taskId,
      machineId,
      await remoteOf(project.workspaceRoot),
      opts.forRun ? { forRun: opts.forRun } : {},
    );
    // A runner from before ADR 0019 would clone the project by itself, into a folder the user never chose. A board's
    // own runner still does, and says so by updating with its app.
    // Not heard from since the board started (Autopilot starting a task right after a restart): asked now, not guessed.
    if (request.project.remote && deps.machines.can(machineId, "checkouts") === null) {
      await deps.machines.refresh(machineId);
    }
    const checkouts = deps.machines.can(machineId, "checkouts");
    if (request.project.remote && checkouts === null) {
      throw new AppError("CONFLICT", `${machine.name} hasn't answered yet; try again once it's connected`);
    }
    if (request.project.remote && checkouts === false && !deps.machines.updatesWithApp(machineId)) {
      throw new AppError(
        "CONFLICT",
        `${machine.name} runs a version that clones projects by itself; update it first, then choose ${project.title}'s folder there`,
      );
    }
    try {
      await deps.work?.syncSettings(machineId);
      // Its Autopilot runs the task by the board's switches from the moment it has it.
      await deps.autopilot?.sync(machineId).catch(() => {});
      const res = await deps.machines.request(machineId, MACHINE_TASKS_PATH, json(request), {
        timeoutMs: HAND_OVER_TIMEOUT_MS,
      });
      if (!res.ok) throw new AppError("CONFLICT", await refusal(res, machine.name));
      try {
        const { head } = LogPosition.parse(await res.json());
        const detail = services().holds.confirm(taskId, machineId, request.state, head, actor);
        logInfo(
          log,
          "machines",
          `handed ${taskLabel(task)} to ${machine.name}${opts.forRun ? " for a run" : ""} (its log at ${head})`,
        );
        try {
          opts.onHeld?.();
        } catch (error) {
          log.warn(`[machines] after handing ${taskLabel(task)} over: ${messageOf(error)}`);
        }
        await afterHandOver(taskId, machine.id, machine.name);
        return detail;
      } catch (error) {
        // The machine has a copy the board won't follow: it gives it up again.
        await deps.machines.request(machineId, machineTaskPath(taskId), { method: "DELETE" }).catch(() => {});
        throw error;
      }
    } catch (error) {
      logInfo(log, "machines", `couldn't hand ${taskLabel(task)} to ${machine.name}: ${messageOf(error)}`);
      throw error;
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
      log.warn(`[machines] couldn't carry out what waited for a task given back: ${messageOf(error)}`);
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
    const machine = services().machines.get(hold.machineId);
    if (opts.force) {
      services().holds.forceRelease(taskId, actor);
      const told = await deps.machines
        .request(machine.id, machineTaskPath(taskId), { method: "DELETE" })
        .then((res) => (res.ok ? "it gave its copy up" : `it answered ${res.status}`))
        .catch(() => "not reached; it drops its copy when it is");
      logInfo(log, "machines", `took ${taskLabel(task)} back from ${machine.name} by force (${told})`);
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
      const res = await deps.machines.request(
        machine.id,
        `${machineTaskPath(taskId)}${search ? `?${search}` : ""}`,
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
      logInfo(log, "machines", `couldn't take ${taskLabel(task)} back from ${machine.name}: ${messageOf(error)}`);
      throw new AppError(
        "CONFLICT",
        `${taskLabel(task)} couldn't be taken back from ${machine.name}: ${messageOf(error)} ` +
          "Taking it back by force doesn't wait for the machine, and loses what it changed since it was last reached.",
      );
    }
    if (services().holds.get(taskId)) {
      logInfo(log, "machines", `${machine.name} hasn't given ${taskLabel(task)} back after ${RELEASE_READS} reads`);
      throw new AppError("CONFLICT", `${machine.name} hasn't given ${taskLabel(task)} back yet; try again`);
    }
    logInfo(log, "machines", `took ${taskLabel(task)} back from ${machine.name}`);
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
    if (
      s.autopilot.runsForTask(task.id, 50).some((run) => !run.dryRun && AUTOPILOT_ACTIVE_STATUSES.includes(run.status))
    )
      return true;
    return s.autopilot.unreachableOn(machineId).some((run) => run.taskId === task.id);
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
        log.warn(`[machines] couldn't hand ${taskLabel(task)} back from its machine: ${messageOf(error)}`);
      }
      return;
    }
    logInfo(log, "machines", `took ${taskLabel(task)} back by itself: ${reason ?? "an action waited for it"}`);
    await fetchBranches(task);
    settleIntents(task.id);
  }

  async function handBackFinished(machineId: string): Promise<void> {
    if (handingBack.has(machineId)) return;
    handingBack.add(machineId);
    try {
      const s = services();
      // A machine from before hand-backs can't say whether the task is busy there: the user pulls it back.
      if (deps.machines.can(machineId, "releaseIfIdle") !== true) return;
      const connected = deps.machines.list().machines.find((m) => m.id === machineId)?.connection === "connected";
      if (!connected) return;
      // What is judged is the board's copy of each task: only once the machine's log has been read through since a wake.
      if (deps.freshness && !deps.freshness.settled(machineId)) return;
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
      log.warn(`[machines] couldn't hand finished tasks back: ${messageOf(error)}`);
    } finally {
      handingBack.delete(machineId);
    }
  }

  return {
    handingOver: (taskId) => handing.has(taskId),

    async handOver(taskId, machineId, actor, opts = {}) {
      const detail = await handOverOne(taskId, machineId, actor, opts);
      if (detail.autopilot === true && !opts.alone) await handOverDependents(taskId, machineId, actor);
      return detail;
    },

    async handOverDependents(taskId, machineId, actor) {
      try {
        if (services().tasks.summary(taskId).autopilot === true) await handOverDependents(taskId, machineId, actor);
      } catch (error) {
        log.warn(`[machines] couldn't hand over what ${taskId} blocks: ${messageOf(error)}`);
      }
    },

    async pullBack(taskId, opts, actor) {
      const hold = services().holds.get(taskId);
      const task = services().tasks.summary(taskId);
      if (!hold) throw new AppError("VALIDATION", `${taskLabel(task)} isn't held by a machine`);
      const machine = services().machines.get(hold.machineId);
      // A forced take-back is for a machine that can't be reached, where a run may hang for its whole grace period;
      // one that answers is asked to give the task back, so a run there is waited for either way.
      const reachable = deps.machines.list().machines.find((m) => m.id === machine.id)?.connection === "connected";
      const going =
        opts.force && !reachable
          ? undefined
          : services()
              .autopilot.runsForTask(taskId, 20)
              .find((run) => !run.dryRun && (run.status === "running" || run.status === "queued"));
      if (going) {
        const title =
          services()
            .autopilot.automations()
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
      logInfo(log, "machines", `pulled ${taskLabel(task)} back from ${machine.name} to run here`);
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

    setToolCaller(call) {
      callTool = call;
    },

    start() {
      if (started) return;
      started = true;
      // A board stopped between a release and carrying out what waited for it does that now.
      settleDue();
      startLoops();
    },

    stop() {
      started = false;
    },
  };
}
