import {
  RUN_HERE,
  cliSessionsBlocked,
  handsOverAtLaunch,
  resolveRunOn,
  runOnLocked,
  taskNumberText,
  type Machine,
  type Project,
  type TaskSummary,
} from "@repo/contracts";

// Where a task runs, as the card, the task panel and the hand-off window show it
// (docs/features/remote-machines.md#choosing-the-machine).

type RunOnTask = Pick<TaskSummary, "kind" | "manual" | "archivedAt" | "status" | "runOn" | "hold"> &
  Partial<Pick<TaskSummary, "ranOn">>;
type RunOnProject = Pick<Project, "workspaceRoot" | "runOn">;
type MachineLike = Pick<Machine, "id" | "name" | "prefix" | "connection" | "lastSeenAt"> &
  Partial<Pick<Machine, "ssh" | "readiness" | "t3">>;

/** A machine that can't be worked with now; `connecting` is only the link coming up, so it isn't counted. */
export function machineOffline(machine: Pick<Machine, "connection">): boolean {
  return machine.connection !== "connected" && machine.connection !== "connecting";
}

/** What the card's number and the panel's chip say about where the task is. */
export type Placement =
  /** It runs here: nothing to show. */
  | { state: "here" }
  /**
   * It hasn't started, and will start on this machine. `atLaunch`: a Backlog task, which a session started on it now
   * hands to the machine first (ADR 0020); a Planned one goes when Autopilot's Start planned starts it.
   */
  | { state: "will"; machine: MachineLike; atLaunch: boolean }
  /** A machine holds it. `machine` is undefined when the board no longer lists it. */
  | {
      state: "held";
      machineId: string;
      machineName: string;
      machine: MachineLike | undefined;
      waiting: number;
      offline: boolean;
    }
  /** Back on this board after a machine held it: the card keeps the machine's letter as history. */
  | { state: "ran"; machineName: string; prefix: string };

export function placementOf(
  task: RunOnTask,
  project: RunOnProject | undefined,
  machines: readonly MachineLike[],
): Placement {
  if (task.hold) {
    const machine = machines.find((m) => m.id === task.hold!.machineId);
    return {
      state: "held",
      machineId: task.hold.machineId,
      machineName: machine?.name ?? task.hold.machineName,
      machine,
      waiting: task.hold.waiting,
      offline: machine ? machineOffline(machine) : false,
    };
  }
  // Where it last ran, unless it is about to start somewhere: the machine's current name, if the board still has it.
  const ran: Placement = task.ranOn
    ? {
        state: "ran",
        machineName: machines.find((m) => m.id === task.ranOn!.machineId)?.name ?? task.ranOn.machineName,
        prefix: task.ranOn.prefix || task.ranOn.machineName.slice(0, 1).toUpperCase(),
      }
    : { state: "here" };
  // A task that started here stays here, whatever it was set to.
  if (runOnLocked(task) || task.kind === "epic" || task.manual || task.archivedAt) return ran;
  const { machineId } = resolveRunOn(task.runOn, project?.runOn, (id) => machines.some((m) => m.id === id));
  const machine = machineId ? machines.find((m) => m.id === machineId) : undefined;
  return machine ? { state: "will", machine, atLaunch: handsOverAtLaunch(task) } : ran;
}

/** A machine a task can be set to run on: paired, and on a version that can take it (it may be away for now). */
export function machineUsable(machine: Pick<Machine, "connection">): boolean {
  return machine.connection !== "unpaired" && machine.connection !== "needs-update";
}

/**
 * Whether the task's machine can be chosen: a code task that hasn't started, in a project with a folder (a repository a
 * machine can clone), on a board with a usable machine.
 */
export function canChooseRunOn(
  task: RunOnTask,
  project: RunOnProject | undefined,
  machines: ReadonlyArray<Pick<Machine, "connection">>,
): boolean {
  if (!machines.some(machineUsable) || !project?.workspaceRoot) return false;
  if (task.kind === "epic" || task.manual || task.archivedAt) return false;
  return !runOnLocked(task);
}

export interface RunOnOption {
  /** What `PUT run-on` takes: null follows the project, `here`, or a machine's id. */
  value: string | null;
  label: string;
  detail: string;
  /** A machine that can't be worked with now; still shown, so the user sees why. */
  disabled: boolean;
  machine?: MachineLike;
}

const CONNECTION_DETAIL: Record<Machine["connection"], string> = {
  connected: "Connected",
  connecting: "Connecting",
  unreachable: "Can't be reached",
  "needs-update": "Needs updating first",
  unpaired: "Needs pairing again",
};

/** The menu: the project's default, this machine, then each connected machine with how it is. */
export function runOnOptions(project: RunOnProject | undefined, machines: readonly MachineLike[]): RunOnOption[] {
  const fallback = machines.find((m) => m.id === project?.runOn);
  return [
    {
      value: null,
      label: "Project default",
      detail: fallback ? fallback.name : "This machine",
      disabled: false,
    },
    {
      value: RUN_HERE,
      label: "This machine",
      detail: "Where the board runs",
      disabled: false,
    },
    ...machines.map((machine) => ({
      value: machine.id,
      label: machine.name,
      // No CLI session opens there (no tmux, no ssh login), but its runs and threads do: it stays a choice.
      detail: cliSessionsBlocked(machine)
        ? "Connected · no CLI sessions until it's fixed"
        : CONNECTION_DETAIL[machine.connection],
      disabled: machineOffline(machine),
      machine,
    })),
  ];
}

/**
 * The card's number with the machine's letter in front: `E` and `182` for #182. A task a machine numbered while the
 * board was away already reads `#E7`, so it keeps that whole, and gets the letter only when another machine has it:
 * the pill never reads like a different task's number.
 */
export function machineNumberParts(
  task: Pick<TaskSummary, "number" | "numberPrefix">,
  placement: Exclude<Placement, { state: "here" }>,
): { letter: string; rest: string } {
  const letter =
    placement.state === "will"
      ? placement.machine.prefix
      : placement.state === "ran"
        ? placement.prefix
        : (placement.machine?.prefix ?? placement.machineName.slice(0, 1).toUpperCase());
  if (!task.numberPrefix) return { letter, rest: String(task.number) };
  const own = `#${taskNumberText(task)}`;
  return task.numberPrefix === letter ? { letter: "", rest: own } : { letter, rest: own };
}

/**
 * The machine menu's header, whichever machine is picked, this one included. For a Backlog task the pick is where the session runs (a launch hands the task over to it,
 * ADR 0020); for a Planned one it is where Autopilot starts the task, so it keeps "Run on" until the move to another
 * machine for sessions that write code lands (#234).
 */
export function runOnMenuLabel(task: RunOnTask): string {
  return handsOverAtLaunch(task) ? "This session runs on" : "Run on";
}

/** The chip before the task starts: "Run on engine", or "Run on this machine". */
export function runOnLabel(placement: Placement): string {
  return placement.state === "will" ? `Run on ${placement.machine.name}` : "Run on this machine";
}

/** The chip once a machine holds the task. */
export function heldLabel(placement: Extract<Placement, { state: "held" }>): string {
  if (placement.offline) return `${placement.machineName} · offline`;
  return placement.waiting > 0
    ? `On ${placement.machineName} · ${placement.waiting} waiting`
    : `On ${placement.machineName}`;
}

/** The panel's line once the task is back from its machine. */
export function ranLabel(placement: Extract<Placement, { state: "ran" }>): string {
  return `Ran on ${placement.machineName}`;
}

/** The sentence a hover or the card's number shows. */
export function placementTitle(placement: Placement, now = Date.now()): string | null {
  switch (placement.state) {
    case "here":
      return null;
    case "will":
      return placement.atLaunch
        ? `Runs on ${placement.machine.name}: a session started on it from here hands it over first, and Autopilot starts it there.`
        : `Starts on ${placement.machine.name}: Autopilot hands it over when it starts the task.`;
    case "ran":
      return `Ran on ${placement.machineName}. It's back on this board now.`;
    case "held": {
      const name = placement.machineName;
      const head = placement.offline
        ? `${name} holds this task but ${sinceText(placement.machine?.lastSeenAt ?? null, now)}. Its agent carries on there; what you change here waits for it.`
        : `${name} holds this task and orders its changes; what you change here goes through it.`;
      if (placement.waiting === 0) return head;
      const edits = placement.waiting === 1 ? "1 change made here is" : `${placement.waiting} changes made here are`;
      return `${head} ${edits} waiting for it: shown already, applied once it can be reached.`;
    }
  }
}

/**
 * The chip's tooltip with the folder the task works in where it runs: the project's checkout on the machine, or its
 * folder here. Left as it is when the folder isn't known (a machine that hasn't said, a project not set up there).
 */
export function withFolder(title: string, placement: Placement, folder: string | null): string {
  if (!folder) return title;
  // Back from a machine ("ran"), the task runs here again: its folder is this board's.
  const there = placement.state === "will" || placement.state === "held";
  return `${title} ${there ? "Its folder there" : "Folder"}: ${folder}.`;
}

/** "hasn't answered since 14:02", or "can't be reached" when it never has. */
export function sinceText(lastSeenAt: string | null, now = Date.now()): string {
  if (!lastSeenAt) return "can't be reached";
  const at = new Date(lastSeenAt);
  const sameDay = new Date(now).toDateString() === at.toDateString();
  const when = sameDay
    ? at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : at.toLocaleDateString([], { month: "short", day: "numeric" });
  return `hasn't answered since ${when}`;
}

/** Whether the hand-off strip shows a machine chip: a choice while the task can still be pointed elsewhere, or the machine that holds it. */
export function stripShowsMachine(placement: Placement, choosable: boolean): boolean {
  return placement.state === "held" || choosable;
}

/** The line under the hand-off strip's chips: only for a warning or an error, never a hint. */
export interface LaunchStatus {
  level: "warning" | "error";
  /** The first sentence, set in bold. */
  headline: string;
  detail: string;
}

/**
 * The machine a thread or session started on the task now runs on: the one that holds it, or the one a Backlog task is
 * handed to at launch (ADR 0020). Null when it starts on this machine. Its T3 Code entry follows that machine's
 * (useHeldT3Entry).
 */
export function sessionMachine(placement: Placement): { machineId: string; machineName: string } | null {
  if (placement.state === "held") return { machineId: placement.machineId, machineName: placement.machineName };
  if (placement.state === "will" && placement.atLaunch) {
    return { machineId: placement.machine.id, machineName: placement.machine.name };
  }
  return null;
}

/**
 * What the hand-off windows say about a task that runs on another machine (ADR 0020): `blocker` when the session can't
 * start from here (the window's Send is off), and the `status` line under the strip.
 *
 * - A Backlog task set to run on a machine is handed to it when the session starts, which then runs there: said as a
 *   warning, since the task stays there until it is pulled back.
 * - A Planned task goes to its machine when Autopilot's Start planned starts it. Planning it doesn't start it, so a
 *   planning session runs on this machine, with a warning saying so; work would start it here, so it is refused.
 * - A task a machine holds gets its threads and sessions there, with nothing to say: the strip's chip names it.
 *
 * `kind` only words it ("thread" or "session"), `taskNumber` names the task in the hand-over ("#237"); whether that machine's T3 Code can start the thread is the T3 window's
 * to say (useHeldT3Entry).
 */
export function launchElsewhere(
  placement: Placement,
  planning: boolean,
  kind: "t3" | "session" = "session",
  taskNumber = "the task",
): { blocker: string | null; status: LaunchStatus | null } {
  const refused = (headline: string, detail: string) => ({
    blocker: `${headline} ${detail}`,
    status: { level: "error" as const, headline, detail },
  });
  if (placement.state !== "will") return { blocker: null, status: null };
  const name = placement.machine.name;
  if (placement.atLaunch) {
    return {
      blocker: null,
      status: {
        level: "warning",
        headline: `This hands ${taskNumber} to ${name} first.`,
        detail: `The ${kind === "t3" ? "thread" : "session"} runs on ${name}, and the task stays there until you pull it back.`,
      },
    };
  }
  if (planning) {
    return {
      blocker: null,
      status: {
        level: "warning",
        headline: `This runs on this machine, not ${name}.`,
        detail: `A Planned task goes to ${name} when Autopilot's Start planned starts it.`,
      },
    };
  }
  return refused(
    `This task runs on ${name}.`,
    "Autopilot's Start planned starts it there once its Autopilot flag is on; a thread or session from here would run on this machine. Choose This machine to start it here, or plan it with Plan with me.",
  );
}
