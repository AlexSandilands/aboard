import { BOARD_RESTARTED_ERROR, type AutopilotRun } from "@repo/contracts";
import type { ActionResult, RunnerResult, RunPatch } from "../../autopilot/types.ts";
import type { Services } from "../../services/types.ts";
import { messageOf, type Logger } from "../util.ts";
import type { JobEnding, RemoteWork } from "./remoteWork.ts";
import { catchUp, type CatchUpDeps } from "./silence.ts";

// A board's runs whose job on a machine it lost touch with: those a restart left going
// (docs/features/remote-machines.md#after-a-restart), which `recover` leaves running and this reads again to end them
// by how their job ended; and those failed because the machine couldn't be reached
// (remote-machines.md#a-machine-that-couldnt-be-reached), whose job is read again once it can be, to correct them.

export interface Reattacher {
  /** Reads the run's job on the machine until it ends, then ends the run. Never throws. */
  reattach(run: AutopilotRun, machineId: string): Promise<void>;
  /**
   * The machine is connected: reads the job of each run that was failed because it couldn't be reached, and corrects
   * the run by how the job really ended. One pass per machine at a time; a call during one does nothing (the next
   * check calls again). Never throws.
   */
  correct(machineId: string): Promise<void>;
}

/** What the runner recorded, without the agent's answer. */
const patchOf = ({ result: _result, output: _output, ...patch }: RunnerResult) => patch;

export function createReattacher(deps: {
  services: () => Services;
  work: Pick<RemoteWork, "reattach" | "forgetJob">;
  /** One round of the machine's log: the board's copy of the task catches up with what the agent did there. */
  pump: CatchUpDeps["pump"];
  /** Whether the machine's link is still making its first try of its routes, so a failed read costs no grace. */
  comingUp?: (machineId: string) => boolean;
  /** A run ended: as the engine's own listener, so the session's link shows it at once. */
  runEnded?: (run: AutopilotRun) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: Logger;
}): Reattacher {
  const log = deps.log ?? console;
  const now = deps.now ?? Date.now;
  const sleep =
    deps.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms).unref();
      }));

  const catchUpDeps = {
    pump: deps.pump,
    ...(deps.comingUp ? { comingUp: deps.comingUp } : {}),
    now,
    sleep,
    log,
  };

  /** What a job that ended well comes to, its action having gone without acting on the answer (`afterRestart`). */
  const finished = (run: AutopilotRun, result: RunnerResult, unacted: string): ActionResult => {
    const s = deps.services();
    const mode = s.autopilot.automations().find((a) => a.key === run.automation)?.afterRestart ?? "flag";
    if (typeof mode === "function") return mode(result, { services: s, run });
    if (mode === "finish") return patchOf(result);
    return { ...patchOf(result), status: "failed", error: unacted, needsAttention: run.taskId !== null };
  };

  /** The run's ending, given its job's. */
  const judge = (run: AutopilotRun, machineName: string, ending: JobEnding): ActionResult => {
    const restarted = `${BOARD_RESTARTED_ERROR} while this run was going`;
    switch (ending.kind) {
      case "done":
        return finished(
          run,
          ending.result,
          `${restarted}. It finished on ${machineName}, but what it answered wasn't acted on: look at the task`,
        );
      case "failed":
      case "unreadable":
        return { status: "failed", error: ending.error, needsAttention: run.taskId !== null };
      case "unreachable":
        return { status: "failed", error: `${restarted}, and ${ending.error}`, needsAttention: run.taskId !== null };
      case "unknown":
      case "never_started":
        // `never_started` is handled before judging; a plain `unknown` comes from a machine that can't say.
        return {
          status: "failed",
          error: `${restarted}. It ran on ${machineName}, where its agent may still be working: look at the task before retrying`,
          needsAttention: run.taskId !== null,
        };
    }
  };

  /** Machines whose unreachable runs are being corrected now. */
  const correcting = new Set<string>();

  /** Reads one run's job again and, once it has ended there, corrects the run by it. */
  const correctOne = async (run: AutopilotRun, machineId: string): Promise<void> => {
    const s = deps.services();
    const machineName = s.machines.get(machineId).name;
    // Gathered rather than written as they come: the run has ended, and is rewritten once.
    const recorded: RunPatch = {};
    const ending = await deps.work.reattach(machineId, run.id, (patch) => Object.assign(recorded, patch));
    // Out of reach again, or an answer that isn't the job's state: a later check asks again.
    if (ending.kind === "unreachable" || ending.kind === "unreadable") return;
    if (ending.kind !== "done" && ending.kind !== "failed") {
      // The machine can't say what became of it (it never got it, or is too old to tell): nothing more to learn.
      s.autopilot.clearUnreachable(run.id);
      return;
    }
    await catchUp(catchUpDeps, machineId, "a run read again once its machine was reached");
    // Retried, or done again, while the job was read: that is what stands now.
    if (!s.autopilot.unreachableOn(machineId).some((r) => r.id === run.id)) return;
    const result: ActionResult =
      ending.kind === "done"
        ? finished(
            run,
            ending.result,
            `It finished on ${machineName} once it could be reached again, but what it answered wasn't acted on: look at the task`,
          )
        : { status: "failed", error: ending.error, needsAttention: run.taskId !== null };
    ended(s.autopilot.correctOutcome(run.id, { ...recorded, ...result }, machineName));
    // The board has the outcome: the machine needn't keep it.
    deps.work.forgetJob(machineId, run.id);
  };

  const ended = (run: AutopilotRun) => {
    try {
      deps.runEnded?.(run);
    } catch (error) {
      log.warn(`[autopilot] run-ended listener failed: ${messageOf(error)}`);
    }
  };

  return {
    async reattach(run, machineId) {
      const s = deps.services();
      let machineName = "the machine";
      try {
        machineName = s.machines.get(machineId).name;
        const ending = await deps.work.reattach(machineId, run.id, (patch) => {
          try {
            s.autopilot.update(run.id, patch);
          } catch (error) {
            log.warn(`[autopilot] couldn't record a re-attached run: ${messageOf(error)}`);
          }
        });
        if (ending.kind === "never_started") {
          ended(s.autopilot.retireUnstarted(run.id));
          return;
        }
        if (ending.kind === "done" || ending.kind === "failed") {
          await catchUp(catchUpDeps, machineId, "a re-attached run");
        }
        const result = judge(run, machineName, ending);
        ended(s.autopilot.finish(run.id, result));
        // Read again once the machine is: its job may still be going there, or have ended since.
        if (ending.kind === "unreachable") s.autopilot.markUnreachable(run.id, machineId);
        // The board has the outcome: the machine needn't keep it.
        if (ending.kind === "done" || ending.kind === "failed") deps.work.forgetJob(machineId, run.id);
      } catch (error) {
        try {
          ended(
            s.autopilot.finish(run.id, {
              status: "failed",
              error: `${BOARD_RESTARTED_ERROR} while this run was going, and reading it again on ${machineName} failed: ${messageOf(error)}`,
              needsAttention: run.taskId !== null,
            }),
          );
        } catch (finishError) {
          // The run went with its task (deleted meanwhile); nothing is left to record it on.
          log.warn(`[autopilot] couldn't end a re-attached run: ${messageOf(finishError)}`);
        }
      }
    },

    async correct(machineId) {
      if (correcting.has(machineId)) return;
      correcting.add(machineId);
      try {
        for (const run of deps.services().autopilot.unreachableOn(machineId)) {
          // Each on its own: a run that went with its task (deleted meanwhile) doesn't keep the rest back.
          await correctOne(run, machineId).catch((error: unknown) => {
            log.warn(`[autopilot] couldn't correct a run once its machine was reached: ${messageOf(error)}`);
          });
        }
      } catch (error) {
        log.warn(`[autopilot] couldn't correct the runs of a machine that was unreachable: ${messageOf(error)}`);
      } finally {
        correcting.delete(machineId);
      }
    },
  };
}
