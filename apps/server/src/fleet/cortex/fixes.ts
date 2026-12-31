import {
  FIX_COMMAND_OPERATION,
  FIX_WITH_AGENT_OPERATION,
  fixOffer,
  fixTitle,
  heldForUpdateReason,
  machineReadiness,
  MachineFixResult,
  T3_LINKS_FIX,
  T3_LINKS_REPAIR_OPERATION,
  type MachineFixId,
  type MachineFixProgress,
  type StartMachineFixInput,
} from "@repo/contracts";
import type { EventBus } from "../../bus.ts";
import { AppError } from "../../errors.ts";
import type { Services } from "../../services/types.ts";
import { messageOf, type Logger } from "../../integrations/util.ts";
import type { FleetIntegration } from "./index.ts";
import type { RemoteWork } from "./remoteWork.ts";

// The board's side of fixing what a machine is missing (docs/features/fleet.md#fixing-from-the-board): the
// card's Fix and Fix with agent. The board names the fix by its id as a task-less job, follows it, and reads the
// machine's status again when it ends, so the card shows the check's new answer. It offers only what fixOffer allows
// and refuses anything else before sending it; the machine checks again with its own OS and sudo. The T3 link repair
// goes as its own operation: it is the runner's code, not a command.

/**
 * Why a fix failed, as the card says it. A runner older than the fix doesn't know its id and refuses the job's
 * arguments (runnerWork.ts), which says nothing useful to the user: the fix is there once the runner is updated.
 */
export function fixError(error: unknown, machineName: string, fix: MachineFixId): string {
  const message = messageOf(error);
  if (!message.includes("can't take those arguments")) return message;
  const title = fixTitle(fix);
  return `${machineName}'s runner can't ${title.charAt(0).toLowerCase()}${title.slice(1)} yet; update it`;
}

export interface MachineFixes {
  /** The fixes asked of the machine, running or ended, newest first. */
  list(machineId: string): MachineFixProgress[];
  /** What a fix would run there: its command, or null for one that is an agent's or the runner's own. Throws as `start` does. */
  offered(machineId: string, input: StartMachineFixInput): string | null;
  /** Starts a fix and answers at once; follow it in `list`. Throws for one the card doesn't offer. */
  start(machineId: string, input: StartMachineFixInput): void;
  /** Stops a fix still running, or forgets one that ended. */
  dismiss(machineId: string, fix: MachineFixId): void;
  /** Sandbox only (`/api/demo`): what `list` shows for a machine, so each state can be seen. Null clears it. */
  demo(machineId: string, fixes: MachineFixProgress[] | null): void;
}

type Entry = MachineFixProgress & { abort: AbortController };

const strip = ({ abort: _abort, ...progress }: Entry): MachineFixProgress => progress;

export function createMachineFixes(deps: {
  services: () => Services;
  fleet: Pick<FleetIntegration, "list" | "refresh">;
  work: Pick<RemoteWork, "taskless">;
  bus: EventBus;
  now?: () => Date;
  log?: Logger;
}): MachineFixes {
  const log = deps.log ?? console;
  const now = () => (deps.now ?? (() => new Date()))().toISOString();
  /** By machine, then fix: one entry per fix, the last asked. */
  const fixes = new Map<string, Map<MachineFixId, Entry>>();
  const demos = new Map<string, MachineFixProgress[]>();
  /**
   * What each item's last failed Fix printed, by machine and fix, until a Fix of it works: an agent that fails after
   * it doesn't take back the offer of another try, nor what the agent is told.
   */
  const commandFailures = new Map<string, string>();
  const failureKey = (machineId: string, fix: MachineFixId) => `${machineId}\0${fix}`;
  const changed = () => deps.bus.publish({ type: "fleet.changed" });
  const of = (machineId: string) => {
    let entries = fixes.get(machineId);
    if (!entries) fixes.set(machineId, (entries = new Map()));
    return entries;
  };

  /** What the card offers for the fix now; throws, saying why, for what it doesn't. */
  const checkOffered = (machineId: string, input: StartMachineFixInput) => {
    if (fixes.get(machineId)?.get(input.fix)?.state === "running") {
      throw new AppError("CONFLICT", "That is being fixed there already");
    }
    const machine = deps.fleet.list().machines.find((m) => m.id === machineId);
    if (!machine) throw new AppError("NOT_FOUND", "That machine isn't connected to this board");
    if (!machine.fixes) {
      throw new AppError("CONFLICT", `${machine.name} runs a version that can't fix things itself; update it first`);
    }
    if (machine.heldForUpdate) throw new AppError("CONFLICT", heldForUpdateReason(machine.name));
    // Every provider: what is offered doesn't depend on which are in use, only on the row being there.
    const row = machineReadiness(machine, undefined)
      .groups.flatMap((g) => g.missing)
      .find((r) => r.fixId === input.fix);
    if (!row) throw new AppError("CONFLICT", `${machine.name} doesn't need that fixed`);
    const failed = commandFailures.get(failureKey(machineId, input.fix));
    const offer = fixOffer(machine, row, failed !== undefined);
    if (input.mode === "command" && !offer.command && !offer.repair) {
      throw new AppError("CONFLICT", `The board can't run ${fixTitle(input.fix)} on ${machine.name}; run it yourself`);
    }
    if (input.mode === "agent" && !offer.agent) {
      throw new AppError("CONFLICT", offer.agentOff ?? `Fix with agent isn't offered for that on ${machine.name}`);
    }
    return { machine, failedOutput: failed || null, command: input.mode === "command" ? offer.command : null };
  };

  const run = async (machineId: string, machineName: string, entry: Entry, failedOutput: string | null) => {
    const opts = { signal: entry.abort.signal };
    const raw =
      entry.fix === T3_LINKS_FIX
        ? await deps.work.taskless(machineId, { scope: "machine" }, T3_LINKS_REPAIR_OPERATION, {}, opts)
        : entry.mode === "command"
          ? await deps.work.taskless(machineId, { scope: "machine" }, FIX_COMMAND_OPERATION, { fix: entry.fix }, opts)
          : await deps.work.taskless(
              machineId,
              { scope: "machine" },
              FIX_WITH_AGENT_OPERATION,
              { fix: entry.fix, machineName, ...(failedOutput ? { failedOutput: failedOutput.slice(-8_000) } : {}) },
              opts,
            );
    const result = MachineFixResult.parse(raw);
    // A command that exits 0 but leaves the check failing (npm installing outside the login shell's PATH) didn't
    // fix it: it counts as a failed Fix, so the agent is offered next.
    const ok = result.ok && result.verified !== false;
    entry.output = result.output || null;
    entry.verified = result.verified;
    entry.state = ok ? "done" : "failed";
    entry.error = ok
      ? null
      : result.exitCode !== null && result.exitCode !== 0
        ? `It exited ${result.exitCode}`
        : entry.fix === T3_LINKS_FIX
          ? "Some links are still broken"
          : result.verified === false
            ? "It ended, but the check still fails"
            : "It didn't finish";
  };

  return {
    list(machineId) {
      const demo = demos.get(machineId);
      if (demo) return demo;
      return [...(fixes.get(machineId)?.values() ?? [])]
        .map((entry) => ({ ...strip(entry), commandFailed: commandFailures.has(failureKey(machineId, entry.fix)) }))
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    },

    offered: (machineId, input) => checkOffered(machineId, input).command,

    start(machineId, input) {
      const entries = of(machineId);
      const { machine, failedOutput } = checkOffered(machineId, input);
      const entry: Entry = {
        fix: input.fix,
        mode: input.mode,
        state: "running",
        output: null,
        error: null,
        verified: null,
        commandFailed: false,
        startedAt: now(),
        endedAt: null,
        abort: new AbortController(),
      };
      entries.set(input.fix, entry);
      changed();
      void (async () => {
        try {
          await run(machineId, machine.name, entry, failedOutput);
        } catch (error) {
          if (entry.abort.signal.aborted) {
            // Stopped is forgotten, as a dismissed one is: the board and the card then offer the same.
            if (entries.get(entry.fix) === entry) {
              entries.delete(entry.fix);
              commandFailures.delete(failureKey(machineId, entry.fix));
            }
          } else {
            entry.state = "failed";
            entry.error = fixError(error, machine.name, entry.fix);
          }
        }
        entry.endedAt = now();
        if (entry.mode === "command" && entry.state === "failed") {
          commandFailures.set(failureKey(machineId, entry.fix), entry.output ?? entry.error ?? "");
        } else if (entry.mode === "command" && entry.state === "done") {
          commandFailures.delete(failureKey(machineId, entry.fix));
        }
        if (entry.state === "failed") log.warn(`[fleet] fix ${entry.fix} on ${machine.name} failed: ${entry.error}`);
        // The machine forgot its checks as the fix ended: the card shows their new answer, not the old one.
        await deps.fleet.refresh(machineId).catch(() => {});
        changed();
      })();
    },

    dismiss(machineId, fix) {
      const entries = fixes.get(machineId);
      const entry = entries?.get(fix);
      if (!entries || !entry) return;
      if (entry.state === "running") entry.abort.abort();
      else {
        entries.delete(fix);
        // Dismissed is forgotten: the card then offers what it would before any Fix, and so does the board.
        commandFailures.delete(failureKey(machineId, fix));
      }
      changed();
    },

    demo(machineId, list) {
      if (list) demos.set(machineId, list);
      else demos.delete(machineId);
      changed();
    },
  };
}
