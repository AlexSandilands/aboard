import {
  CHOOSE_A_MACHINE,
  SAIL_ORCHESTRATE,
  inQuietHours,
  localTimeZone,
  minuteOfDayIn,
  minutesSlotsIn,
  orchestrateNeedsLooking,
  type SailEngineSettings,
  type SailScopeEntry,
  type OrchestrateState,
  type TaskSummary,
} from "@repo/contracts";
import { formatRelativeTimeLabel } from "~/lib/timestampFormat";
import { runStatusLabel } from "./sail.logic";

// ── Orchestrate's section of the lane popover, and the pill's timer ───────

/** "12:34", or "1:02:03" from an hour up. Never negative: a slot that has come reads 0:00 until the pass runs. */
export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** The pill's short form: "12m", "<1m", "2h", "1h 5m". Minutes round up, so it never reads 0m before the slot. */
export function formatPillCountdown(ms: number): string {
  if (ms < 60_000) return "<1m";
  const minutes = Math.ceil(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

/**
 * What Orchestrate's section says about the next check, given the server's state and the clock. The slot is counted
 * here from `everyMinutes` on the clock of the server it runs on, so the countdown rolls on to the next slot without waiting for the server.
 */
export type OrchestrateLine =
  | { kind: "running"; text: string }
  | { kind: "requested"; text: string }
  | { kind: "held"; text: string }
  | { kind: "countdown"; text: string; nextAt: Date };

export function orchestrateLine(
  state: Pick<
    OrchestrateState,
    "enabled" | "everyMinutes" | "hold" | "running" | "requestedAt" | "timeZone" | "machineName" | "wait" | "quietUntil"
  >,
  now: Date,
): OrchestrateLine {
  if (state.running) return { kind: "running", text: "Running…" };
  // A request waits out Pause Sail like any run, so the pause is what to say.
  if (state.requestedAt && state.hold !== "paused")
    return { kind: "requested", text: "Run requested: it starts when a run slot is free" };
  switch (state.hold) {
    case "off":
      return { kind: "held", text: "Off in this project" };
    case "paused":
      return { kind: "held", text: "Paused: no checks until Sail resumes" };
    case "machine":
      return { kind: "held", text: machineHold(state) };
    case "quiet_hours":
      return {
        kind: "held",
        text: `Quiet hours${state.machineName ? ` on ${state.machineName}` : ""}: no checks ${state.quietUntil ? `until ${state.quietUntil}` : "for now"}`,
      };
    case "daily_cap":
      return { kind: "held", text: "Today's cap is reached: no checks until tomorrow" };
    case "idle":
      return { kind: "held", text: "Idle: nothing to check" };
    case "unchanged":
      return { kind: "held", text: "Waiting: nothing has changed since the last check" };
    case null: {
      const nextAt = minutesSlotsIn(state.timeZone ?? localTimeZone(), state.everyMinutes, now).next;
      return { kind: "countdown", text: `Next check in ${formatCountdown(nextAt.getTime() - now.getTime())}`, nextAt };
    }
  }
}

/** Which machine Orchestrate waits for on a cloud server, and why, or that none is chosen. */
function machineHold({ machineName, wait }: Pick<OrchestrateState, "machineName" | "wait">): string {
  if (wait?.reason === "no-repository") return wait.detail;
  // On Any machine: none has room now, and the next look picks again.
  if (wait?.reason === "none-free") return `No machine can take it now: ${wait.detail}`;
  if (!machineName) return `${CHOOSE_A_MACHINE}: no checks until you do`;
  // Letting go names the machine it waits for, which isn't this one.
  if (wait?.reason === "letting-go") return wait.detail;
  return wait ? `Waiting for ${machineName}: ${wait.detail}` : `Waiting for ${machineName}`;
}

/** "Last ran 17m ago · Done", "Started just now", or "No runs yet". */
export function lastRunText(lastRun: OrchestrateState["lastRun"]): string {
  if (!lastRun) return "No runs yet";
  if (lastRun.status === "queued" || lastRun.status === "running") {
    return `Started ${formatRelativeTimeLabel(lastRun.startedAt ?? lastRun.createdAt)}`;
  }
  return `Last ran ${formatRelativeTimeLabel(lastRun.finishedAt ?? lastRun.createdAt)} · ${runStatusLabel(lastRun)}`;
}

/** Whether a project has a task Orchestrate would look at; without one its slots don't run. */
export const projectHasOrchestrateWork = (
  tasks: ReadonlyArray<
    Pick<TaskSummary, "projectId" | "archivedAt" | "status" | "attention" | "autoMerge" | "manual" | "links">
  >,
  projectId: string,
): boolean => tasks.some((t) => t.projectId === projectId && orchestrateNeedsLooking(t));

/**
 * When the lane pill counts down to Orchestrate's next check in the project, or null for no timer: Orchestrate off
 * there, Pause Sail, a run going (the pill sweeps instead), no machine that can take it (a cloud board), quiet hours at
 * the slot, or nothing to look at. Worked out
 * from what the board already has, so every lane needn't ask the server; the daily caps are left to the popover.
 */
export function pillTimerAt(input: {
  entries: ReadonlyArray<SailScopeEntry> | undefined;
  paused: boolean | undefined;
  running: boolean;
  /** The limits it runs under: the board's, or its machine's on a cloud board. */
  engine: Pick<SailEngineSettings, "quietHours"> | undefined;
  /** The clock it goes by: the board's own unless given. */
  timeZone?: string | null | undefined;
  /** On a cloud board, nothing can take a look now: no machine, or one that is waited for. */
  waiting?: boolean | undefined;
  /** The project has a task Orchestrate would look at (projectHasOrchestrateWork). */
  hasWork: boolean;
  now: Date;
}): Date | null {
  const entry = input.entries?.find((e) => e.automation === SAIL_ORCHESTRATE);
  if (!entry?.enabled || input.paused || input.running || input.waiting || !input.hasWork) return null;
  const every = entry.effectiveConfig.everyMinutes;
  const zone = input.timeZone ?? localTimeZone();
  const { next } = minutesSlotsIn(zone, typeof every === "number" && every > 0 ? every : 30, input.now);
  if (input.engine && inQuietHours(input.engine.quietHours, minuteOfDayIn(zone, next))) return null;
  return next;
}
