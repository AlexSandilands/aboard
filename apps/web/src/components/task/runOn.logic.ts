import {
  machineOptionOf,
  RUN_HERE,
  cliSessionsBlocked,
  handsOverAtLaunch,
  resolveRunOn,
  runOnLocked,
  taskLabel,
  taskNumberText,
  type HeldIntent,
  type Machine,
  type WaitingOnHeld,
  type MachineOption,
  type MachineProjectView,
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
      /** Archive, delete or move asked here, done once the machine gives the task back. */
      intents: readonly HeldIntent[];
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
      intents: task.hold.intents ?? [],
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

/** Which part of the menu a machine sits in (docs/features/remote-machines.md#choosing-the-machine). */
export type RunOnGroup = "ready" | "set-up" | "offline";

export interface RunOnOption {
  /** What `PUT run-on` takes: null follows the project, `here`, or a machine's id. */
  value: string | null;
  label: string;
  detail: string;
  /** A machine that can't be worked with now; still shown, so the user sees why. */
  disabled: boolean;
  machine?: MachineLike;
  /** The machine's state for the project; absent for the project default and this machine. */
  state?: MachineOption;
  group?: RunOnGroup;
  /** Picking it opens Set up first: the project isn't set up there, so the board would refuse it as it is. */
  needsSetUp: boolean;
}

const CONNECTION_DETAIL: Record<Machine["connection"], string> = {
  connected: "Connected",
  connecting: "Connecting",
  unreachable: "Can't be reached",
  "needs-update": "Needs updating first",
  unpaired: "Needs pairing again",
};

/** The project's checkout on a machine, from that machine's Projects view; undefined while it isn't known. */
export type CheckoutOf = (machineId: string) => Pick<MachineProjectView, "state" | "path"> | undefined;

function machineDetail(machine: MachineLike, state: MachineOption): string {
  // No CLI session opens there (no tmux, no ssh login), but its runs and threads do: it stays a choice.
  const noSessions = cliSessionsBlocked(machine);
  switch (state.state) {
    case "ready":
      if (!state.folder) break;
      return noSessions ? `${state.folder} · no CLI sessions until it's fixed` : state.folder;
    case "not-set-up":
      return `${state.reason ?? "Not set up"} · Set up…`;
    case "unavailable":
      return state.reason ?? CONNECTION_DETAIL[machine.connection];
    case "offline":
      return CONNECTION_DETAIL[machine.connection];
    case "unknown":
      break;
  }
  return noSessions ? "Connected · no CLI sessions until it's fixed" : CONNECTION_DETAIL[machine.connection];
}

/**
 * The menu: the project's default, this machine, then each machine with the project's state there. A machine it isn't
 * set up on is picked through Set up; one that can't say (an older runner, not heard from yet) can be picked as it is.
 */
export function runOnOptions(
  project: RunOnProject | undefined,
  machines: readonly MachineLike[],
  checkoutOf: CheckoutOf = () => undefined,
  /** A machine whose Projects view is still being read: shown as checking, and not picked until it is known. */
  loading: (machineId: string) => boolean = () => false,
): RunOnOption[] {
  const fallback = machines.find((m) => m.id === project?.runOn);
  return [
    {
      value: null,
      label: "Project default",
      detail: fallback ? fallback.name : "This machine",
      disabled: false,
      needsSetUp: false,
    },
    {
      value: RUN_HERE,
      label: "This machine",
      detail: "Where the board runs",
      disabled: false,
      needsSetUp: false,
    },
    ...machines.map((machine): RunOnOption => {
      const state = machineOptionOf(machineOffline(machine), checkoutOf(machine.id));
      if (state.state === "unknown" && loading(machine.id)) {
        return {
          value: machine.id,
          label: machine.name,
          detail: "Checking…",
          disabled: true,
          machine,
          state,
          group: "ready",
          needsSetUp: false,
        };
      }
      return {
        value: machine.id,
        label: machine.name,
        detail: machineDetail(machine, state),
        disabled: state.state === "offline" || state.state === "unavailable",
        machine,
        state,
        group:
          state.state === "offline" || state.state === "unavailable"
            ? "offline"
            : state.state === "not-set-up"
              ? "set-up"
              : "ready",
        needsSetUp: state.state === "not-set-up",
      };
    }),
  ];
}

const GROUP_LABELS: Record<RunOnGroup, string> = {
  ready: "Ready",
  "set-up": "Needs setting up",
  offline: "Can't be reached",
};

/**
 * The menu in its parts: the project default and this machine first, then machines under Ready, Needs setting up and
 * Can't be reached, each in the board's order. Empty parts are left out.
 */
export function runOnGroups(options: readonly RunOnOption[]): Array<{ label: string | null; options: RunOnOption[] }> {
  const groups: Array<{ label: string | null; options: RunOnOption[] }> = [
    { label: null, options: options.filter((o) => !o.group) },
  ];
  for (const group of ["ready", "set-up", "offline"] as const) {
    const inGroup = options.filter((o) => o.group === group);
    if (inGroup.length > 0) groups.push({ label: GROUP_LABELS[group], options: inGroup });
  }
  return groups;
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
  const waiting = placement.waiting + placement.intents.length;
  return waiting > 0 ? `On ${placement.machineName} · ${waiting} waiting` : `On ${placement.machineName}`;
}

/** What an action waiting for the machine is, as a verb: "archive", "move to another project", "delete". */
const INTENT_TEXT: Record<HeldIntent["action"], string> = {
  archive: "archive",
  delete: "delete",
  move_project: "move to another project",
  archive_project: "archive its project",
  delete_project: "delete its project",
};

/** "Archive", or "Archive its epic" when the epic's archive waits for this task. */
export function intentText(intent: HeldIntent, taskId: string): string {
  const text = INTENT_TEXT[intent.action] + (intent.targetId === taskId ? "" : " its epic");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * What an update asked of a held task (or an epic with held tasks) that waits for the machine instead of happening now:
 * the archive or move the response doesn't show yet. Null when it happened, or wasn't asked.
 */
export function waitingAfterUpdate(
  input: { archived?: boolean; projectId?: string },
  detail: Pick<TaskSummary, "number" | "numberPrefix" | "kind" | "archivedAt" | "projectId" | "hold">,
): { action: "archive" | "move_project"; title: string; description: string } | null {
  const label = taskLabel(detail);
  const who = detail.hold ? detail.hold.machineName : null;
  const once = who ? `once ${who} gives it back` : "once its tasks are back from their machine";
  if (input.archived === true && detail.archivedAt === null) {
    return {
      action: "archive",
      title: `${label} is archived ${once}`,
      description: "It stays on the board until then.",
    };
  }
  if (input.projectId !== undefined && input.projectId !== detail.projectId) {
    return {
      action: "move_project",
      title: `${label} moves ${once}`,
      description: "It stays in this project until then.",
    };
  }
  return null;
}

const INTENT_LABEL: Record<HeldIntent["action"], string> = {
  delete: "Deleting",
  archive: "Archiving",
  move_project: "Moving",
  delete_project: "Deleting",
  archive_project: "Archiving",
};

/** "Archived once #3 is back from engine": an epic's action waiting for held tasks of it. */
export function waitingOnHeldText(waiting: WaitingOnHeld): string {
  const done = {
    archive: "Archived",
    delete: "Deleted",
    move_project: "Moves to another project",
    archive_project: "Its project is archived",
    delete_project: "Its project is deleted",
  }[waiting.action];
  const which = listText(waiting.tasks);
  const from = waiting.machines.length > 0 ? ` from ${listText(waiting.machines)}` : "";
  return `${done} once ${which} ${waiting.tasks.length === 1 ? "is" : "are"} back${from}`;
}

/**
 * The card's badge while an action waits for the machine: "Archiving", "Moving" or "Deleting", with its hover text;
 * null with none.
 */
export function intentBadge(
  task: Pick<TaskSummary, "id" | "hold" | "waitingOnHeld">,
): { label: string; title: string } | null {
  const intents = task.hold?.intents ?? [];
  // A delete outranks the rest: the task is going either way.
  const intent = intents.find((i) => i.action === "delete" || i.action === "delete_project") ?? intents[0];
  if (!intent || !task.hold) {
    // An epic, which no machine holds, waiting for tasks of it that one does.
    const waiting = task.waitingOnHeld?.find((w) => w.action === "delete") ?? task.waitingOnHeld?.[0];
    return waiting ? { label: INTENT_LABEL[waiting.action], title: waitingOnHeldText(waiting) } : null;
  }
  const once = `once ${task.hold.machineName} gives it back`;
  const epic = intent.targetId === task.id ? "" : "With its epic: ";
  const what = {
    delete: { label: "Deleting", title: `${epic}deleted ${once}` },
    archive: { label: "Archiving", title: `${epic}archived ${once}` },
    move_project: { label: "Moving", title: `${epic}moves to another project ${once}` },
    delete_project: { label: "Deleting", title: `its project is deleted ${once}` },
    archive_project: { label: "Archiving", title: `its project is archived ${once}` },
  }[intent.action];
  return { label: what.label, title: what.title.charAt(0).toUpperCase() + what.title.slice(1) };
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
      const edits =
        placement.waiting === 0
          ? ""
          : ` ${placement.waiting === 1 ? "1 change made here is" : `${placement.waiting} changes made here are`} waiting for it: shown already, applied once it can be reached.`;
      const actions = [...new Set(placement.intents.map((i) => INTENT_TEXT[i.action]))];
      const intents =
        actions.length === 0
          ? ""
          : ` ${capitalized(listText(actions))} ${actions.length === 1 ? "is" : "are"} waiting for it: done once ${name} gives the task back.`;
      return `${head}${edits}${intents}`;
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

/**
 * What a Run on choice waiting for a clone does with the machine's latest view of the project: `save` once the folder
 * is ready and the clone gone, `drop` once the clone failed or was cancelled, `wait` otherwise. `fresh` is whether the
 * view was read after the clone started (or showed it running): until then a failed entry is one from an earlier try
 * (the server keeps it until dismissed), and no entry is the view from before the clone.
 */
export function pendingCloneOutcome(
  view: Pick<MachineProjectView, "state" | "clone"> | undefined,
  fresh: boolean,
): "save" | "drop" | "wait" {
  if (!view || view.clone?.state === "running") return "wait";
  if (view.state === "ready" && !view.clone) return "save";
  if (!fresh) return "wait";
  return "drop";
}

/** Where a Run on choice is saved: one task's Run on, or its project's Runs on. */
export interface RunOnPlace {
  projectId: string;
  target: { kind: "task"; taskId: string } | { kind: "project" };
}

/** Whether two choices are for the same task (or the same project's Runs on), whichever machine they pick. */
export function samePlace(a: RunOnPlace, b: RunOnPlace): boolean {
  if (a.projectId !== b.projectId || a.target.kind !== b.target.kind) return false;
  return a.target.kind === "project" || (b.target.kind === "task" && a.target.taskId === b.target.taskId);
}

/**
 * The choices still waiting for a clone once another choice is made for `place`: a later choice for the same task or
 * project replaces the waiting one, whether it waits too (another Set up) or is saved at once (a Ready machine, This
 * machine, Project default), so a clone finishing later never undoes it.
 */
export function withoutPlace<T extends RunOnPlace>(pending: readonly T[], place: RunOnPlace): T[] {
  return pending.filter((p) => !samePlace(p, place));
}

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
/** "a", "a and b", "a, b and c". */
export const listText = (items: readonly string[]) =>
  items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
