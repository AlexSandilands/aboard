import {
  codeMachineOf,
  machineOptionOf,
  machineWait,
  movesForCode,
  needsApproval,
  needsMachine,
  ANY_MACHINE,
  RUN_HERE,
  cliSessionsBlocked,
  handsOverAtLaunch,
  lettingGoText,
  prMergeAction,
  resolveRunOn,
  runOnLocked,
  taskLabel,
  taskNumberText,
  type HeldIntent,
  type Machine,
  type MachinePick,
  type WaitingOnHeld,
  type MachineOption,
  type MachineWait,
  type ProviderId,
  type MachineProjectView,
  type MoveCheck,
  type Project,
  type SessionLaunchOptions,
  type T3LaunchOptions,
  type TaskBranch,
  type TaskLettingGo,
  type RunOnSource,
  type TaskSummary,
} from "@repo/contracts";

// Where a task runs, as the card, the task panel and the hand-off window show it
// (docs/features/fleet.md#choosing-the-machine).

export type RunOnTask = Pick<TaskSummary, "kind" | "manual" | "archivedAt" | "status" | "runOn" | "hold"> &
  Partial<Pick<TaskSummary, "ranOn" | "gate" | "epicRunOn" | "machinePick">>;
type RunOnProject = Pick<Project, "workspaceRoot" | "runOn"> & Partial<Pick<Project, "repository" | "onMachine">>;

/**
 * Whether a machine can have the project: it has a folder here or, on a cloud board, where no project has one, the
 * address of the repository to clone there, or a folder on one machine (cortex.md#projects-by-machine-and-folder).
 */
export const runsOnMachines = (
  project: (Pick<Project, "workspaceRoot"> & Partial<Pick<Project, "repository" | "onMachine">>) | undefined,
  inCloud: boolean,
): boolean => !!(project?.workspaceRoot || (inCloud && (project?.repository || project?.onMachine)));

/** What the Run on menu says of a machine other than the one a project's folder is on. */
export const OTHER_MACHINES_FOLDER = "The project's folder is on another machine";
type MachineLike = Pick<Machine, "id" | "name" | "prefix" | "connection" | "lastSeenAt"> &
  Partial<Pick<Machine, "ssh" | "readiness" | "t3" | "note">>;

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
   * hands to the machine first (ADR 0020); a Planned one goes when Sail's Start planned starts it. `inCloud`: on a cloud
   * board the pick only says where it runs, and a Planned task goes with a session too.
   */
  | {
      state: "will";
      machine: MachineLike;
      atLaunch: boolean;
      inCloud?: true;
      /** On Any machine: the board picked this one as the task went, and it is on its way there (ADR 0039). */
      picked?: true;
      /** Why the board picked it, in a sentence with no full stop. */
      reason?: string;
      /** The machines that lost the task before they started it, so the board picked again, oldest first. */
      lost?: readonly string[];
      /** On a cloud board, whose choice the machine is: the task's own, or its epic's or project's. */
      source?: RunOnSource;
      /** The project is a folder on this machine (cortex.md#projects-by-machine-and-folder), so it runs nowhere else. */
      folder?: true;
    }
  /**
   * A cloud board's task on Any machine that hasn't gone yet: the board picks the machine when Sail or a session starts
   * it (ADR 0039). `source` says whose choice it follows.
   */
  | { state: "any"; source: RunOnSource; atLaunch: boolean; lost?: readonly string[] }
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
      /** The board gave the machine up as disconnected, and turned Sail off for the task (fleet.md#disconnected-machines). */
      disconnected?: boolean;
      /** On Any machine: why the board picked this machine (ADR 0039). */
      pickedWhy?: string;
      /** Picked, and not told yet that it may start: a disconnect gives the task back to be picked again. */
      beforeGoAhead?: boolean;
    }
  /** Back on this board after a machine held it: the card keeps the machine's letter as history. */
  | { state: "ran"; machineName: string; prefix: string };

export function placementOf(
  task: RunOnTask,
  project: RunOnProject | undefined,
  machines: readonly MachineLike[],
  inCloud = false,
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
      ...(task.hold.disconnectedAt ? { disconnected: true } : {}),
      ...(task.machinePick?.machineId === task.hold.machineId
        ? { pickedWhy: task.machinePick.reason, ...(task.machinePick.goAheadAt ? {} : { beforeGoAhead: true }) }
        : {}),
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
  const known = (id: string) => machines.some((m) => m.id === id);
  const resolved = resolveRunOn(task.runOn, project?.runOn, known, task.epicRunOn);
  const atLaunch = handsOverAtLaunch(task, inCloud);
  if (resolved.any && inCloud) {
    // Picked as it went, and on its way there: the machine it goes to, until the hold comes.
    const pick = task.machinePick;
    const picked = pick?.machineId ? machines.find((m) => m.id === pick.machineId) : undefined;
    const lost = pick?.lost.length ? { lost: pick.lost } : {};
    return picked
      ? { state: "will", machine: picked, atLaunch, inCloud: true, picked: true, reason: pick!.reason, ...lost }
      : { state: "any", source: resolved.source, atLaunch, ...lost };
  }
  const machine = resolved.machineId ? machines.find((m) => m.id === resolved.machineId) : undefined;
  if (!machine) return ran;
  return {
    state: "will",
    machine,
    atLaunch,
    ...(inCloud ? { inCloud: true as const, source: resolved.source } : {}),
    ...(inCloud && project?.onMachine ? { folder: true as const } : {}),
  };
}

/** What a choice of where tasks run reads as in a menu's detail: a machine's name, Any machine, or null for none. */
export function choiceName(runOn: string | null | undefined, machines: ReadonlyArray<Pick<Machine, "id" | "name">>) {
  if (runOn === ANY_MACHINE) return "Any machine";
  return machines.find((m) => m.id === runOn)?.name ?? null;
}

/**
 * What a cloud board's Planned task needs of a machine before it can start (fleet.md#choosing-a-machine-on-cortex):
 * `choose` while it has none, `waiting` while the one it runs on can't take it. Null when it can start, when it has
 * started, and on a board that runs tasks itself.
 */
export type MachineNeed =
  | { kind: "choose"; title: string; detail: string }
  /** On Any machine, and no machine can take it now (the board's pick preview says why). */
  | { kind: "no-machine"; title: string; detail: string }
  | { kind: "waiting"; title: string; detail: string; wait: MachineWait };

export function machineNeed(
  task: RunOnTask,
  project: (RunOnProject & Pick<Project, "id" | "title">) | undefined,
  machines: readonly Machine[],
  inCloud: boolean,
  providersInUse?: readonly ProviderId[],
): MachineNeed | null {
  if (!inCloud || !project || !runsOnMachines(project, inCloud) || task.status !== "planned") return null;
  const placement = placementOf(task, project, machines, inCloud);
  // On Any machine the board picks one with room as it goes: why none can take it now is the board's to say (its pick
  // preview), and a picked machine is only where it goes this time.
  if (placement.state === "any" || (placement.state === "will" && placement.picked)) return null;
  if (placement.state === "will") {
    const machine = machines.find((m) => m.id === placement.machine.id);
    const wait = machine ? machineWait(machine, { repository: null, ...project }, providersInUse) : null;
    if (!wait) return null;
    return {
      kind: "waiting",
      title: `Waiting for ${placement.machine.name}`,
      detail:
        `${wait.detail}. The task runs there and nowhere else, ` +
        (needsApproval(task) ? "once you approve it and the machine can take it." : "and starts once it can."),
      wait,
    };
  }
  if (placement.state === "held" || !needsMachine(task, null)) return null;
  return {
    kind: "choose",
    title: "Choose a machine",
    detail:
      machines.length === 0
        ? "Nothing can run this task until a machine is connected to this board, in Settings, Fleet."
        : `${project.title} has no default machine, so this task starts nowhere until you choose one.`,
  };
}

/**
 * What a cloud board's Planned task on Any machine needs when no machine can take it now: `pick` is the board's
 * preview of its pick (GET /api/tasks/:id/machine-pick). Null when one can, or for any other task.
 */
export function anyMachineNeed(
  task: RunOnTask,
  project: RunOnProject | undefined,
  machines: readonly MachineLike[],
  inCloud: boolean,
  pick: MachinePick | null | undefined,
): MachineNeed | null {
  if (!inCloud || task.status !== "planned" || !pick || pick.machineId) return null;
  if (placementOf(task, project, machines, inCloud).state !== "any") return null;
  // A machine's name keeps its case: "engine is offline", not "Engine is offline".
  const reason = machines.some((m) => pick.reason.startsWith(m.name)) ? pick.reason : capitalized(pick.reason);
  return {
    kind: "no-machine",
    title: "Waiting for a machine",
    detail:
      `${reason}. The board picks a machine with room ` +
      (needsApproval(task) ? "once you approve it and one can take it." : "as soon as one can take it."),
  };
}

/**
 * An epic's Run on chip on a cloud board: where its tasks run unless one has a machine of its own (`runOn`, the epic's
 * own choice), or its project's default when it has none.
 */
export function epicRunOnChipText(
  runOn: string | null | undefined,
  project: Pick<Project, "runOn"> | undefined,
  machines: ReadonlyArray<Pick<Machine, "id" | "name">>,
): { full: string; short: string; title: string } {
  const own = choiceName(runOn, machines);
  const unless = "unless one has a machine of its own";
  if (own) {
    return {
      full: `Tasks on ${own === "Any machine" ? "any machine" : own}`,
      short: own === "Any machine" ? "Any" : own,
      title:
        own === "Any machine"
          ? `This epic's tasks run on any machine, ${unless}: the board picks a ready one with room as each starts.`
          : `This epic's tasks run on ${own}, ${unless}.`,
    };
  }
  const fallback = choiceName(project?.runOn, machines);
  return {
    full: "Tasks: project default",
    short: "Default",
    title: `This epic's tasks run where its project's do (${fallback ?? "no machine yet"}), ${unless}. Choose a machine or Any machine for all of them.`,
  };
}

/**
 * The hand-off window's chip for a task on Any machine, from the board's pick preview: the machine a session started
 * now would go to, or that none can take it, with why. The launch picks again as it starts.
 */
export function anyPreviewText(pick: MachinePick | null | undefined): { label: string; title: string | null } {
  if (!pick) return { label: "Any machine", title: null };
  if (!pick.machineId) {
    return { label: "Any machine: none free", title: `No machine can take it now: ${pick.reason}.` };
  }
  return {
    label: `Any machine: ${pick.name}`,
    title: `Started now, it goes to ${pick.name}: ${pick.reason}. The board picks again as it starts, with the latest word of each machine.`,
  };
}

/** A machine a task can be set to run on: paired, and on a version that can take it (it may be away for now). */
export function machineUsable(machine: Pick<Machine, "connection">): boolean {
  return machine.connection !== "unpaired" && machine.connection !== "needs-update";
}

/**
 * Whether the task's machine can be chosen: a code task that hasn't started, in a project a
 * machine can have (runsOnMachines), on a board with a usable machine.
 */
export function canChooseRunOn(
  task: RunOnTask,
  project: RunOnProject | undefined,
  machines: ReadonlyArray<Pick<Machine, "connection">>,
  inCloud = false,
): boolean {
  // In the cloud a machine that is away can be chosen too: the task waits for it.
  if (!(inCloud ? machines.length > 0 : machines.some(machineUsable)) || !runsOnMachines(project, inCloud))
    return false;
  if (task.kind === "epic" || task.manual || task.archivedAt) return false;
  return !runOnLocked(task);
}

/** Which part of the menu a machine sits in (docs/features/fleet.md#choosing-the-machine). */
export type RunOnGroup = "ready" | "set-up" | "waiting" | "offline";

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
  /** The user's note on the machine, such as "strong GPU". */
  note?: string;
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

function machineDetail(machine: MachineLike, state: MachineOption, inCloud: boolean): string {
  // No CLI session opens there (no tmux, no ssh login), but its runs and threads do: it stays a choice. A cloud board's
  // machine starts its sessions by itself, so ssh to it doesn't matter there.
  const noSessions = cliSessionsBlocked(machine, undefined, { detached: inCloud });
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
  /** A board in the cloud: nothing runs where it is, so staying there means waiting for a machine. */
  inCloud = false,
  /** Why a machine can't take the project's tasks now (machineWait), which a cloud board's menu says. */
  waitOf: (machineId: string) => MachineWait | null = () => null,
  /**
   * `epicRunOn`: the task is in an epic with a choice of its own, which its default follows. `epic`: the menu is an
   * epic's, for its tasks, which has no "this machine".
   */
  scope: { epicRunOn?: string | null | undefined; epic?: boolean } = {},
): RunOnOption[] {
  const fromEpic = !scope.epic && !!scope.epicRunOn && scope.epicRunOn !== RUN_HERE;
  const fallback = choiceName(fromEpic ? scope.epicRunOn : project?.runOn, machines);
  // A folder on a machine is worked on there only: no other machine, no Any machine, and no "no machine" to choose.
  const folderOn = inCloud ? (project?.onMachine?.machineId ?? null) : null;
  if (folderOn) {
    const all = runOnOptions({ ...project!, onMachine: null }, machines, checkoutOf, loading, inCloud, waitOf, scope);
    return all.flatMap((option): RunOnOption[] => {
      if (option.value === RUN_HERE || option.value === ANY_MACHINE) return [];
      if (option.value === null || option.value === folderOn) return [option];
      return [{ ...option, detail: OTHER_MACHINES_FOLDER, disabled: true, group: "waiting", needsSetUp: false }];
    });
  }
  return [
    {
      value: null,
      label: fromEpic ? "Epic's choice" : "Project default",
      detail: fallback ?? (inCloud ? "No machine" : "This machine"),
      disabled: false,
      needsSetUp: false,
    },
    ...(scope.epic
      ? []
      : [
          {
            value: RUN_HERE,
            label: inCloud ? "No machine" : "This machine",
            detail: inCloud ? "Stays on the board until you choose one" : "Where the board runs",
            disabled: false,
            needsSetUp: false,
          },
        ]),
    ...(inCloud
      ? [
          {
            value: ANY_MACHINE,
            label: "Any machine",
            detail: "The board picks a ready one with room when it starts",
            disabled: false,
            needsSetUp: false,
          },
        ]
      : []),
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
          ...noteOf(machine),
        };
      }
      const wait = inCloud ? waitOf(machine.id) : null;
      const detail = machineDetail(machine, state, inCloud);
      return {
        value: machine.id,
        label: machine.name,
        // Set up is offered by its own detail; anything else in the way is said with what it costs: the wait.
        detail: wait && state.state !== "not-set-up" ? `${WAIT_DETAIL[wait.reason]} · tasks wait for it` : detail,
        // A cloud board's task goes nowhere until it starts, so one can be set to a machine that is away.
        disabled: !inCloud && (state.state === "offline" || state.state === "unavailable"),
        machine,
        ...noteOf(machine),
        state,
        group:
          state.state === "offline" || state.state === "unavailable"
            ? "offline"
            : state.state === "not-set-up"
              ? "set-up"
              : wait
                ? "waiting"
                : "ready",
        needsSetUp: state.state === "not-set-up",
      };
    }),
  ];
}

const noteOf = (machine: MachineLike): { note?: string } => (machine.note ? { note: machine.note } : {});

const WAIT_DETAIL: Record<MachineWait["reason"], string> = {
  "not-for-board": "Doesn't work for this board",
  offline: "Offline",
  update: "Needs an update",
  "not-set-up": "Not set up",
  "signed-out": "No agent signed in",
  t3: "T3 Code can't start threads there",
  "no-provider": "No provider switched on",
};

const GROUP_LABELS: Record<RunOnGroup, string> = {
  ready: "Ready",
  "set-up": "Needs setting up",
  waiting: "Can't start tasks now",
  offline: "Can't be reached",
};

/**
 * The menu in its parts: the project default and this machine first, then machines under Ready, Needs setting up, Can't
 * start tasks now and Can't be reached, each in the board's order. Empty parts are left out.
 */
export function runOnGroups(options: readonly RunOnOption[]): Array<{ label: string | null; options: RunOnOption[] }> {
  const groups: Array<{ label: string | null; options: RunOnOption[] }> = [
    { label: null, options: options.filter((o) => !o.group) },
  ];
  for (const group of ["ready", "set-up", "waiting", "offline"] as const) {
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
  placement: Exclude<Placement, { state: "here" | "any" }>,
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
 * ADR 0020); for a Planned one it is where Sail starts the task, so it keeps "Run on" until the move to another
 * machine for sessions that write code lands (#234).
 */
export function runOnMenuLabel(task: RunOnTask): string {
  return handsOverAtLaunch(task) ? "This session runs on" : "Run on";
}

/** The chip before the task starts, with a short text for a phone, where the header has no room for the sentence. */
export function runOnChipText(
  placement: Placement,
  handingTo: string | null,
  inCloud = false,
  /** Set while the chosen machine can't take the task (machineNeed). */
  waiting = false,
): { full: string; short: string } {
  if (waiting && placement.state === "will") {
    return { full: `Waiting for ${placement.machine.name}`, short: placement.machine.name };
  }
  if (waiting && placement.state === "any") return { full: "Waiting for a machine", short: "Any" };
  if (handingTo) return { full: `Handing over to ${handingTo}…`, short: `To ${handingTo}` };
  if (placement.state === "any") return { full: "Run on any machine", short: "Any" };
  if (placement.state === "will" && placement.picked) {
    return { full: `Going to ${placement.machine.name}`, short: placement.machine.name };
  }
  if (inCloud && placement.state !== "will") return { full: "Choose a machine", short: "Machine" };
  return placement.state === "will"
    ? { full: `Run on ${placement.machine.name}`, short: placement.machine.name }
    : { full: "Run on this machine", short: "Here" };
}

/** The machine a pick hands the task to: the picked one, or the project's default's. Null when it stays here. */
export function handOverTo(
  runOn: string | null,
  project: Pick<Project, "runOn"> | undefined,
  machines: ReadonlyArray<Pick<Machine, "id" | "name">>,
  epicRunOn?: string | null,
): string | null {
  const { machineId } = resolveRunOn(runOn, project?.runOn, (id) => machines.some((m) => m.id === id), epicRunOn);
  return machines.find((m) => m.id === machineId)?.name ?? null;
}

/**
 * The machines a held task can be reassigned to (fleet.md#reassigning-a-task): each other one the board knows, with why
 * it can't have the task when it can't. Empty for a finished task, which nothing goes on with.
 */
export function reassignOptions(
  task: Pick<TaskSummary, "hold" | "status">,
  project: RunOnProject | undefined,
  machines: readonly MachineLike[],
  checkoutOf: CheckoutOf = () => undefined,
  loading: (machineId: string) => boolean = () => false,
): Array<{ machineId: string; name: string; disabledReason: string | null }> {
  if (!task.hold || task.status === "done") return [];
  return runOnOptions(project, machines, checkoutOf, loading).flatMap((o) =>
    o.machine && o.machine.id !== task.hold!.machineId
      ? [
          {
            machineId: o.machine.id,
            name: o.machine.name,
            // Set up is done in the machine's own menu: this popover has no room for it.
            disabledReason: o.disabled || o.needsSetUp ? o.detail.replace(/ · Set up…$/, "") : null,
          },
        ]
      : [],
  );
}

/** What reassigning does, for its confirmation. */
export function reassignText(placement: Extract<Placement, { state: "held" }>, to: string): string {
  const from = placement.machineName;
  return placement.offline
    ? `${to} goes on from what ${from} pushed, on a new branch. Once ${from} is back, its agent is stopped, its work that wasn't pushed goes to its old branch, and what it said meanwhile goes in the Logbook.`
    : `${from} stops its agent and pushes its work first. ${to} then goes on from there, on a new branch; the old branch stays as it is.`;
}

/** The held chip's popover: since when the machine has the task. One picked in the panel may not have started yet. */
export function heldSinceText(
  task: Pick<TaskSummary, "status">,
  placement: Extract<Placement, { state: "held" }>,
): string {
  const name = placement.machineName;
  return task.status === "backlog" || task.status === "planned"
    ? `Handed to ${name}, not started yet · stays there until it's pulled back or reassigned`
    : `Runs on ${name} since it started · stays there until it's pulled back or reassigned`;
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
    case "any":
      return (
        `Runs on any machine${whoseChoice(placement.source)}: when Sail or a session starts it, the board picks a ` +
        `ready machine with room, and the task goes there. Until then it stays on this board.${lostText(placement.lost)}`
      );
    case "will": {
      const name = placement.machine.name;
      if (placement.picked) {
        const why = placement.reason ? ` (${placement.reason})` : "";
        return `Going to ${name}: the board picked it to run this task${why}, and hands it over now.${lostText(placement.lost)}`;
      }
      if (placement.folder) {
        return `Runs on ${name}, where its project's folder is: it goes there when Sail or a session starts it, and to no other machine. Until then it stays on this board.`;
      }
      if (placement.inCloud) {
        return `Runs on ${name}${whoseChoice(placement.source)}: it goes there when Sail or a session starts it. Until then it stays on this board, and you can choose another machine.`;
      }
      const when = placement.atLaunch
        ? `Runs on ${name}: a session started on it from here hands it over first, and Sail starts it there.`
        : `Starts on ${name}: Sail hands it over when it starts the task.`;
      return `${when} Until then this board holds it, and ${name} can't change it; pick ${name} again under Run on to hand it over now.`;
    }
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
      const picked = placement.pickedWhy ? ` The board picked it on Any machine: ${placement.pickedWhy}.` : "";
      return `${head}${picked}${edits}${intents}`;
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

/**
 * The line under the hand-off strip's chips: only for a warning or an error, never a hint, and while the board checks
 * whether a started task can move (`checking`).
 */
export interface LaunchStatus {
  level: "warning" | "error" | "checking";
  /** The first sentence, set in bold. */
  headline: string;
  detail: string;
  /** The machine with the code can't be reached: the line offers to take the task back without it. */
  takeBack?: { machineName: string };
}

/**
 * The machine a thread or session started on the task now runs on: the one that holds it, or the one a Backlog task is
 * handed to at launch (ADR 0020), or on Any machine the one the board would pick now (`preview`; the launch picks again
 * as it starts, ADR 0039). Null when it starts on this machine, or no machine can take it. Its T3 Code entry follows
 * that machine's (useHeldT3Entry).
 */
export function sessionMachine(
  placement: Placement,
  preview?: MachinePick | null,
): { machineId: string; machineName: string } | null {
  if (placement.state === "held") return { machineId: placement.machineId, machineName: placement.machineName };
  if (placement.state === "will" && placement.atLaunch) {
    return { machineId: placement.machine.id, machineName: placement.machine.name };
  }
  if (placement.state === "any" && placement.atLaunch && preview && preview.machineId !== null) {
    return { machineId: preview.machineId, machineName: preview.name };
  }
  return null;
}

/**
 * What the hand-off windows say about a task that runs on another machine (ADR 0020): `blocker` when the session can't
 * start from here (the window's Send is off), and the `status` line under the strip.
 *
 * - A Backlog task set to run on a machine is handed to it when the session starts, which then runs there: said as a
 *   warning, since the task stays there until it is pulled back.
 * - A Planned task goes to its machine when Sail's Start planned starts it. Planning it doesn't start it, so a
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
        detail: `A Planned task goes to ${name} when Sail's Start planned starts it.`,
      },
    };
  }
  return refused(
    `This task runs on ${name}.`,
    "Sail's Start planned starts it there once its Sail flag is on; a thread or session from here would run on this machine. Choose This machine to start it here, or plan it with Plan with me.",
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

// Moving a started task (#234, ADR 0020): a session that writes code, started from the hand-off window on another
// machine than the one with the task's code, moves the task there first. The strip's chip picks the machine.

/**
 * Whether the hand-off window's strip offers to move the task for this session: a started code task, a session that
 * writes code, a project with a folder and a board with a usable machine.
 */
export function canMoveForSession(
  task: RunOnTask,
  project: RunOnProject | undefined,
  machines: ReadonlyArray<Pick<Machine, "connection">>,
  writesCode: boolean,
  inCloud = false,
): boolean {
  return writesCode && movesForCode(task) && runsOnMachines(project, inCloud) && machines.some(machineUsable);
}

/** The strip's value for where the task's code is now: the machine that holds it, or `here`. */
export function codeValueOf(task: Pick<TaskSummary, "hold">): string {
  return codeMachineOf(task) ?? RUN_HERE;
}

/**
 * The move menu: this machine, then the machines under Ready, Needs setting up and Can't be reached. The one with the
 * code says so; the others say they move the task. A machine the project isn't set up on can't be picked here: a
 * started task isn't handed to a machine without its folder.
 */
export function moveOptions(
  task: Pick<TaskSummary, "hold">,
  taskNumber: string,
  project: RunOnProject | undefined,
  machines: readonly MachineLike[],
  checkoutOf: CheckoutOf = () => undefined,
  loading: (machineId: string) => boolean = () => false,
  inCloud = false,
): RunOnOption[] {
  const code = codeValueOf(task);
  return (
    runOnOptions(project, machines, checkoutOf, loading, inCloud)
      // A session can't move to a board in the cloud: nothing would run it there.
      // A move goes to a machine you name: Any machine is a choice for where a task starts.
      .filter((o) => o.value !== null && o.value !== ANY_MACHINE && !(inCloud && o.value === RUN_HERE))
      .map((o): RunOnOption => {
        if (o.value === code) {
          // Not its folder (set in the folder's type), but where the code is now.
          const { state: _folder, ...rest } = o;
          return { ...rest, detail: `Has ${taskNumber}'s code now`, disabled: false, needsSetUp: false };
        }
        if (o.value === RUN_HERE) return { ...o, detail: `Where the board runs · moves ${taskNumber} here` };
        if (o.needsSetUp)
          return { ...o, detail: o.detail.replace(/ · Set up…$/, ""), disabled: true, needsSetUp: false };
        // A move needs the machine now, unlike a choice saved for later.
        if (o.state?.state === "offline") return { ...o, disabled: true };
        return o.disabled ? o : { ...o, detail: `${o.detail} · moves ${taskNumber} here` };
      })
  );
}

/**
 * The line for a move the strip has picked: grey while the board checks the machine with the code, red when it
 * refuses (with a take-back offer when that machine can't be reached), and the move warning when it can go.
 */
export function moveStatus(
  check: { data: MoveCheck | undefined; pending: boolean; error: string | null },
  kind: "t3" | "session",
  taskNumber: string,
  fromName: string,
  /**
   * The ref the window's workspace starts from (`origin/` or not), or null for the project's checkout. The line says
   * the session carries on from the task's branch only while it does; left out, it is taken to.
   */
  startsFrom?: string | null,
): LaunchStatus {
  const what = kind === "t3" ? "thread" : "session";
  if (check.error) return { level: "error", headline: `Couldn't check ${fromName}.`, detail: check.error };
  if (check.pending || !check.data) {
    return { level: "checking", headline: `Checking ${fromName}…`, detail: "for work that isn't pushed yet." };
  }
  const { from, to, branch, refusal } = check.data;
  if (refusal) {
    return {
      level: "error",
      headline: refusal.headline,
      detail: refusal.detail,
      ...(refusal.reason === "offline" ? { takeBack: { machineName: from.name } } : {}),
    };
  }
  const start = startsFrom === undefined ? branch : startsFrom;
  const carriesOn =
    branch && start && start.replace(/^origin\//, "") === branch
      ? ` and carries on from ${branch}`
      : start
        ? `, starting from ${start}`
        : "";
  if (!to.machineId) {
    return {
      level: "warning",
      headline: `This moves ${taskNumber} back to this machine first.`,
      detail: `${from.name}'s work is pushed; this machine fetches it, and the ${what} runs here${carriesOn}.`,
    };
  }
  if (!from.machineId) {
    return {
      level: "warning",
      headline: `This moves ${taskNumber} to ${to.name} first.`,
      detail: `Its work here is pushed; the ${what} runs on ${to.name}${carriesOn}, and the task stays there until you pull it back.`,
    };
  }
  return {
    level: "warning",
    headline: `This moves ${taskNumber} from ${from.name} to ${to.name} first.`,
    detail: `${from.name}'s work is pushed; the ${what} runs on ${to.name}${carriesOn}.`,
  };
}

/** Why the window's send is off for a move: while the board checks, and when it refuses. Null when it can go. */
export function moveBlocker(status: LaunchStatus | null): string | null {
  if (!status || status.level === "warning") return null;
  return `${status.headline} ${status.detail}`;
}

/**
 * The branch a moved session starts from by default (#234): the task's branch as its links name it (an open PR's head
 * first, as the server lists them), which the new machine fetches from origin. Null when the task names none.
 */
export function moveStartBranch(
  taskBranches: ReadonlyArray<{ name: string; inactive: boolean }> | undefined,
): string | null {
  const branches = taskBranches ?? [];
  return (branches.find((b) => !b.inactive) ?? branches[0])?.name ?? null;
}

/** The branch a moved session's checks found, pinned with the task's branches when its links don't name it. */
function withTaskBranch(taskBranches: readonly TaskBranch[] | undefined, branch: string): TaskBranch[] {
  const list = taskBranches ?? [];
  if (list.some((b) => b.name === branch)) return [...list];
  return [
    {
      name: branch,
      sources: [{ kind: "agent_session", label: "Its last work", inactive: false }],
      worktreePath: null,
      inactive: false,
    },
    ...list,
  ];
}

/**
 * A moved session's launch options with the branch to carry on from (`moveBranch`, from the move check or the task's
 * links) on origin's refs, so the window starts from it even when its links name no branch (a CLI session's) or this
 * checkout hasn't fetched it (#234). The new machine fetches origin before it makes the worktree.
 */
export function withMoveSessionBranch(
  options: SessionLaunchOptions | undefined,
  branch: string | null,
): SessionLaunchOptions | undefined {
  if (!options || !branch) return options;
  const ref = `origin/${branch}`;
  return {
    ...options,
    branches: options.branches.includes(ref) ? options.branches : [ref, ...options.branches],
    taskBranches: withTaskBranch(options.taskBranches, branch),
  };
}

/** The same for the T3 window's options. */
export function withMoveT3Branch(
  options: T3LaunchOptions | undefined,
  branch: string | null,
): T3LaunchOptions | undefined {
  if (!options || !branch) return options;
  const ref = `origin/${branch}`;
  const has = options.refs.some((r) => r.isRemote && r.name === ref);
  return {
    ...options,
    refs: has
      ? options.refs
      : [{ name: ref, isRemote: true, current: false, isDefault: false, worktreePath: null }, ...options.refs],
    taskBranches: withTaskBranch(options.taskBranches, branch),
  };
}
/** Whose choice a cloud board's task follows, after its machine: nothing for its own. */
const whoseChoice = (source: RunOnSource | undefined): string =>
  source === "epic" ? ", as its epic says" : source === "project" ? ", as its project says" : "";

/** The machines that dropped out before starting the task, so the board picked again. */
const lostText = (lost: readonly string[] | undefined): string =>
  lost?.length ? ` ${listText([...lost])} dropped out before starting it, so the board picked again.` : "";

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** A machine's tasks at once after one press of − or +, held to what the board takes (SailLimits.maxConcurrent). */
export const stepLimit = (current: number, by: 1 | -1): number =>
  Math.min(MACHINE_LIMIT_MAX, Math.max(1, current + by));
export const MACHINE_LIMIT_MAX = 10;

/** "a", "a and b", "a, b and c". */
export const listText = (items: readonly string[]) =>
  items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

/**
 * A task taken back by force from a machine that was away, while the board waits for that machine to let go of its
 * copy (fleet.md#taking-a-task-back). `mergeLinkId`: the PR Merge now merges, when the wait is all that stops it.
 */
export interface LettingGoView {
  title: string;
  detail: string;
  machines: readonly TaskLettingGo[];
  mergeLinkId: string | null;
}

export function lettingGoView(task: Pick<TaskSummary, "status" | "links" | "lettingGo">): LettingGoView | null {
  const machines = task.lettingGo ?? [];
  if (machines.length === 0) return null;
  const mergeable = task.links.find((l) => l.kind === "pr" && prMergeAction(task.status, l.snapshot) === "merge");
  const one = machines.length === 1;
  const who = one ? machines[0]!.machineName : "they";
  return {
    title: lettingGoText(machines),
    detail:
      `The task was taken back while ${one ? `${who} was` : "they were"} away. Sail leaves it alone until ` +
      `${who} ${one ? "reconnects and drops its" : "reconnect and drop their"} copy: an agent there may still be working on it.` +
      (mergeable ? " That's all that stops the pull request merging." : ""),
    machines,
    mergeLinkId: mergeable?.id ?? null,
  };
}

/** The PR flags a machine can fix and a cloud server can't. */
const STUCK_PR_FLAGS: ReadonlySet<string> = new Set(["pr_conflict", "pr_checks_failing"]);

/**
 * On a cloud board, a task nobody holds whose PR is stuck on a conflict or failing checks: the server merges but can't
 * fix, so its flag offers to hand the task to a machine, whose Sail and agents can (fleet.md#choosing-a-machine-on-cortex).
 * Never done by itself. The machines that can take it now, the one it is set to run on first; null when there is
 * nothing to offer.
 */
export function stuckPrHandOver(
  task: RunOnTask & Pick<TaskSummary, "attention">,
  project: (RunOnProject & Pick<Project, "id" | "title">) | undefined,
  machines: readonly Machine[],
  inCloud: boolean,
  providersInUse?: readonly ProviderId[],
): Machine[] | null {
  if (!inCloud || task.hold || !project || !runsOnMachines(project, inCloud)) return null;
  if (task.kind === "epic" || task.manual || task.archivedAt || task.status === "done") return null;
  if (!task.attention.some((a) => STUCK_PR_FLAGS.has(a.kind))) return null;
  const ready = machines.filter(
    (m) => m.connection === "connected" && !machineWait(m, { repository: null, ...project }, providersInUse),
  );
  const { machineId } = resolveRunOn(
    task.runOn,
    project.runOn,
    (id) => machines.some((m) => m.id === id),
    task.epicRunOn,
  );
  const ordered = [...ready.filter((m) => m.id === machineId), ...ready.filter((m) => m.id !== machineId)];
  return ordered.length > 0 ? ordered : null;
}

/** Whether a flag is one stuckPrHandOver offers a machine for. */
export const offersHandOver = (kind: string): boolean => STUCK_PR_FLAGS.has(kind);
