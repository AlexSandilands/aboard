import {
  approvingFrom,
  codeMachineOf,
  machineOptionOf,
  machineWait,
  movesForCode,
  needsApproval,
  needsMachine,
  ANY_MACHINE,
  chosenRunOn,
  RUN_HERE,
  cliSessionsBlocked,
  handsOverAtLaunch,
  goesAtPick,
  listAllows,
  machineListOf,
  machineListPhrase,
  machineListText,
  machineListValue,
  resolveRunOn,
  taskNumberText,
  type Machine,
  type MachineList,
  type MachinePick,
  type MachineOption,
  type MachineWait,
  type ProviderId,
  type MachineProjectView,
  type MoveCheck,
  type Project,
  type SessionLaunchOptions,
  type T3LaunchOptions,
  type TaskBranch,
  type RunOnSource,
  type SetRunOnInput,
  type TaskSummary,
  taskTarget,
  type TargetFields,
} from "@repo/contracts";

// Where a task runs, as the card, the task panel and the hand-off window show it
// (docs/features/fleet.md#choosing-the-machine).

export type RunOnTask = Pick<TaskSummary, "kind" | "manual" | "archivedAt" | "status" | "runOn" | "hold"> &
  Partial<Pick<TaskSummary, "ranOn" | "gate" | "epicRunOn" | "machinePick">> &
  TargetFields;
type RunOnProject = Pick<Project, "workspaceRoot" | "runOn"> & Partial<Pick<Project, "repository" | "onMachine">>;

/**
 * Whether a machine can have the project: the address of the repository to clone there, or a folder on one machine
 * (cortex.md#projects-by-machine-and-folder). A folder of the server's own counts too, from before it ran nothing.
 */
export const runsOnMachines = (
  project: (Pick<Project, "workspaceRoot"> & Partial<Pick<Project, "repository" | "onMachine">>) | undefined,
): boolean => !!(project?.workspaceRoot || project?.repository || project?.onMachine);

/** What the Run on menu says of a machine other than the one a project's folder is on. */
export const OTHER_MACHINES_FOLDER = "The project's folder is on another machine";
type MachineLike = Pick<Machine, "id" | "name" | "prefix" | "connection" | "lastSeenAt"> &
  Partial<Pick<Machine, "readiness" | "t3" | "note" | "takesWork" | "color">>;

/** A machine that can't be worked with now; `connecting` is only the link coming up, so it isn't counted. */
export function machineOffline(machine: Pick<Machine, "connection">): boolean {
  return machine.connection !== "connected" && machine.connection !== "connecting";
}

/** Whether the machine a task is on, or will start on, can't be worked with now: its card's number is grey and struck through. */
export const placementOffline = (placement: Placement): boolean =>
  placement.state === "held" ? placement.offline : placement.state === "will" && machineOffline(placement.machine);

/** What the card's number and the panel's chip say about where the task is. */
export type Placement =
  /** No machine has it or is chosen: nothing to show. */
  | { state: "here" }
  /**
   * It hasn't started, and will start on this machine. The pick only says where it runs: it stays on the board until
   * Sail or a session starts it, which hands it to the machine first (ADR 0020).
   */
  | {
      state: "will";
      machine: MachineLike;
      /** On Any machine: the board picked this one as the task went, and it is on its way there (ADR 0039). */
      picked?: true;
      /** Why the board picked it, in a sentence with no full stop. */
      reason?: string;
      /** Whose choice the machine is: the task's own, or its epic's or project's. Unset once the board picked it. */
      source?: RunOnSource;
      /** The project is a folder on this machine (cortex.md#projects-by-machine-and-folder), so it runs nowhere else. */
      folder?: true;
    }
  /**
   * A task on Any machine that hasn't gone yet: the board picks the machine when Sail or a session starts
   * it (ADR 0039). `source` says whose choice it follows, `list` the machines it picks among when they aren't all
   * (ADR 0054), `runOn` the choice as it is stored.
   */
  | { state: "any"; source: RunOnSource; runOn: string; list?: ListWords }
  /** A machine holds it. `machine` is undefined when the board no longer lists it. */
  | {
      state: "held";
      machineId: string;
      machineName: string;
      machine: MachineLike | undefined;
      offline: boolean;
      /** The board gave the machine up as disconnected, and turned Sail off for the task (fleet.md#disconnected-machines). */
      disconnected?: boolean;
      /** On Any machine: why the board picked this machine (ADR 0039). */
      pickedWhy?: string;
    }
  /** Back on this board after a machine held it: the card keeps the machine's letter as history. */
  | { state: "ran"; machineName: string; prefix: string; color?: number | null };

/** How a list of machines reads (fleet.md#several-machines). */
export interface ListWords {
  /** In a few words, for a chip or a card: "Engine or Bridge", "Any but shuttle". */
  short: string;
  /** Inside a sentence, with every machine named: "any machine but shuttle". */
  phrase: string;
  /** "Only these" with every machine on it removed. */
  empty: boolean;
}

export const listWords = (list: MachineList, machines: ReadonlyArray<Pick<Machine, "id" | "name">>): ListWords => ({
  short: machineListText(list, machines),
  phrase: machineListPhrase(list, machines),
  empty: list.mode === "only" && !machines.some((m) => list.ids.includes(m.id)),
});

/** After "Run on": a list in a few words, with no capital in the middle of the line. */
const onList = (words: Pick<ListWords, "short">) => words.short.replace(/^Any\b/, "any");

/** A task on a list that none of its machines can take now. */
const waitingForList = (words: ListWords) => (words.empty ? words.short : `Waiting for ${onList(words)}`);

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
      offline: machine ? machineOffline(machine) : false,
      ...(task.hold.disconnectedAt ? { disconnected: true } : {}),
      ...(task.machinePick?.machineId === task.hold.machineId ? { pickedWhy: task.machinePick.reason } : {}),
    };
  }
  // Where it last ran, unless it is about to start somewhere: the machine's current name, if the board still has it.
  const ranThere = task.ranOn ? machines.find((m) => m.id === task.ranOn!.machineId) : undefined;
  const ran: Placement = task.ranOn
    ? {
        state: "ran",
        machineName: ranThere?.name ?? task.ranOn.machineName,
        prefix: task.ranOn.prefix || task.ranOn.machineName.slice(0, 1).toUpperCase(),
        ...(ranThere ? { color: ranThere.color } : {}),
      }
    : { state: "here" };
  // A task that started stays where it is, whatever it was set to.
  if (!handsOverAtLaunch(task)) return ran;
  const known = (id: string) => machines.some((m) => m.id === id);
  const resolved = resolveRunOn(task.runOn, project?.runOn, known, task.epicRunOn);
  const chosen = chosenRunOn(task.runOn, project?.runOn, known, task.epicRunOn);
  if (chosen && resolved.any) {
    // Picked as it went, and on its way there: the machine it goes to, until the hold comes.
    const pick = task.machinePick;
    const picked = pick?.machineId ? machines.find((m) => m.id === pick.machineId) : undefined;
    return picked
      ? { state: "will", machine: picked, picked: true, reason: pick!.reason }
      : {
          state: "any",
          source: resolved.source,
          runOn: chosen.runOn,
          ...(resolved.list ? { list: listWords(resolved.list, machines) } : {}),
        };
  }
  const machine = resolved.machineId ? machines.find((m) => m.id === resolved.machineId) : undefined;
  if (!machine) return ran;
  return {
    state: "will",
    machine,
    source: resolved.source,
    ...(project?.onMachine ? { folder: true as const } : {}),
  };
}

/** The choice the board picks a machine by, for a task that hasn't gone yet; null when it picks none for it. */
export const boardPicksBy = (placement: Placement): string | null =>
  placement.state === "any" ? placement.runOn : null;

/**
 * The list a card names (fleet.md#several-machines): the task's own or its epic's, until it goes. A project's isn't
 * repeated on each of its cards.
 */
export const cardListWords = (placement: Placement): ListWords | null =>
  placement.state === "any" && placement.source !== "project" ? (placement.list ?? null) : null;

/** What a choice of where tasks run reads as: a machine's name, Any machine, a list in a few words, or null for none. */
export function choiceName(runOn: string | null | undefined, machines: ReadonlyArray<Pick<Machine, "id" | "name">>) {
  if (runOn === ANY_MACHINE) return "Any machine";
  const list = machineListOf(runOn);
  if (list) return machineListText(list, machines);
  return machines.find((m) => m.id === runOn)?.name ?? null;
}

/**
 * What a Planned task needs of a machine before it can start (fleet.md#choosing-a-machine-on-cortex): `choose` while it
 * has none, `waiting` while the one it runs on can't take it. Null when it can start, and when it has started.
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
  providersInUse?: readonly ProviderId[],
): MachineNeed | null {
  if (!project || !runsOnMachines(project) || task.status !== "planned") return null;
  const placement = placementOf(task, project, machines);
  // On Any machine the board picks one with room as it goes: why none can take it now is the board's to say (its pick
  // preview), and a picked machine is only where it goes this time.
  if (placement.state === "any" || (placement.state === "will" && placement.picked)) return null;
  if (placement.state === "will") {
    const machine = machines.find((m) => m.id === placement.machine.id);
    const wait = machine
      ? machineWait(machine, { repository: null, ...project }, providersInUse, taskTarget(task))
      : null;
    if (!wait) return null;
    return {
      kind: "waiting",
      title: `Waiting for ${placement.machine.name}`,
      detail: `${wait.detail}.${needsApproval(task) ? " It also needs your approval." : ""}`,
      wait,
    };
  }
  if (placement.state === "held" || !needsMachine(task, null)) return null;
  return {
    kind: "choose",
    title: "Choose a machine",
    detail: machines.length === 0 ? "No machine is connected yet" : `${project.title} has no default machine`,
  };
}

/**
 * What a Planned task on Any machine needs when no machine can take it now: `pick` is the board's
 * preview of its pick (GET /api/tasks/:id/machine-pick). Null when one can, or for any other task.
 */
export function anyMachineNeed(
  task: RunOnTask,
  project: RunOnProject | undefined,
  machines: readonly MachineLike[],
  pick: MachinePick | null | undefined,
): MachineNeed | null {
  if (task.status !== "planned" || !pick || pick.machineId) return null;
  const placement = placementOf(task, project, machines);
  if (placement.state !== "any") return null;
  // A machine's name keeps its case: "engine is offline", not "Engine is offline".
  const reason = machines.some((m) => pick.reason.startsWith(m.name)) ? pick.reason : capitalized(pick.reason);
  return {
    kind: "no-machine",
    title: placement.list ? waitingForList(placement.list) : "Waiting for a machine",
    detail: `${reason}.${needsApproval(task) ? " It also needs your approval." : ""}`,
  };
}

/**
 * An epic's Run on chip: where its tasks run unless one has a machine of its own (`runOn`, the epic's
 * own choice), or its project's default when it has none.
 */
export function epicRunOnChipText(
  runOn: string | null | undefined,
  project: Pick<Project, "runOn"> | undefined,
  machines: ReadonlyArray<Pick<Machine, "id" | "name">>,
): { full: string; short: string; title: string } {
  const own = choiceName(runOn, machines);
  const unless = "unless one has a machine of its own";
  const list = machineListOf(runOn);
  if (list) {
    const words = listWords(list, machines);
    return {
      full: words.empty ? words.short : `Run on ${onList(words)}`,
      short: words.short,
      title: words.empty
        ? `Every machine this epic's tasks were set to run on has been removed, so they wait, ${unless}. Choose others.`
        : `This epic's tasks run on ${words.phrase}, ${unless}: the board picks a ready one with room as each starts.`,
    };
  }
  if (own) {
    return {
      full: `Run on ${own === "Any machine" ? "any machine" : own}`,
      short: own === "Any machine" ? "Any" : own,
      title:
        own === "Any machine"
          ? `This epic's tasks run on any machine, ${unless}: the board picks a ready one with room as each starts.`
          : `This epic's tasks run on ${own}, ${unless}.`,
    };
  }
  const fallback = choiceName(project?.runOn, machines);
  return {
    full: "Run on",
    short: "Run on",
    title: `This epic's tasks run where its project's do (${fallback ?? "no machine yet"}), ${unless}. Choose a machine or Any machine for all of them.`,
  };
}

/**
 * The hand-off window's chip for a task on Any machine, from the board's pick preview: the machine a session started
 * now would go to, or that none can take it, with why. The launch picks again as it starts.
 */
export function anyPreviewText(
  pick: MachinePick | null | undefined,
  /** The machines it picks among, when the task is on a list. */
  list?: ListWords,
): { label: string; title: string | null } {
  const among = list?.short ?? "Any machine";
  if (!pick) return { label: among, title: null };
  if (!pick.machineId) {
    return {
      label: list?.empty ? among : `${among}: none free`,
      title: `No machine can take it now: ${pick.reason}.`,
    };
  }
  return {
    label: `${among}: ${pick.name}`,
    title: `Started now, it goes to ${pick.name}: ${pick.reason}. The board picks again as it starts, with the latest word of each machine.`,
  };
}

/** A machine a task can be set to run on: paired, and on a version that can take it (it may be away for now). */
export function machineUsable(machine: Pick<Machine, "connection">): boolean {
  return machine.connection !== "revoked" && machine.connection !== "needs-update";
}

/**
 * Whether the task's machine can be chosen: a code task that hasn't started, in a project a machine can have
 * (runsOnMachines), on a board with a machine. One that is away can be chosen too: the task waits for it.
 */
export function canChooseRunOn(
  task: RunOnTask,
  project: RunOnProject | undefined,
  machines: ReadonlyArray<Pick<Machine, "connection">>,
): boolean {
  if (machines.length === 0 || !runsOnMachines(project)) return false;
  return handsOverAtLaunch(task);
}

/**
 * Whether the panel offers a machine for a task that started with none (a card dragged by hand): picking one puts the
 * task there at once, so only the panel's chip offers it, never the hand-off window's, whose pick is only saved.
 */
export function canPlaceNow(
  task: RunOnTask,
  project: RunOnProject | undefined,
  machines: ReadonlyArray<Pick<Machine, "connection">>,
): boolean {
  return machines.length > 0 && runsOnMachines(project) && goesAtPick(task);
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
  /** Known not to be set up there, whatever else is in the way and whether or not the menu offers Set up. */
  notSetUp?: true;
  /** Whether it is set up there is still being read. */
  checking?: true;
  /** The user's note on the machine, such as "strong GPU", or the machines Any machine leaves out. */
  note?: string;
  /** Opens the chooser of several machines (fleet.md#several-machines) instead of being a choice itself. */
  several?: true;
}

const CONNECTION_DETAIL: Record<Machine["connection"], string> = {
  connected: "Connected",
  connecting: "Connecting",
  unreachable: "Can't be reached",
  "needs-update": "Needs updating first",
  revoked: "Credential revoked: add it again",
};

/** The project's checkout on a machine, from that machine's Projects view; undefined while it isn't known. */
export type CheckoutOf = (machineId: string) => Pick<MachineProjectView, "state" | "path"> | undefined;

function machineDetail(machine: MachineLike, state: MachineOption): string {
  // No CLI session opens there (no tmux), but its runs and threads do: it stays a choice.
  const noSessions = cliSessionsBlocked(machine);
  switch (state.state) {
    case "ready":
      if (!state.folder) break;
      return noSessions ? `${state.folder} · no CLI sessions until it's fixed` : state.folder;
    case "not-set-up":
      // Under Needs setting up, "Not set up" says it again: only a reason of its own is kept.
      return state.reason && state.reason !== WAIT_DETAIL["not-set-up"] ? `${state.reason} · Set up…` : "Set up…";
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
 * The menu: the project's default, no machine, Any machine, then each machine with the project's state there. A machine
 * it isn't set up on is picked through Set up; one that can't say (an older runner, not heard from yet) can be picked as
 * it is, and so can one that is away, since the task goes nowhere until it starts.
 */
export function runOnOptions(
  project: RunOnProject | undefined,
  machines: readonly MachineLike[],
  checkoutOf: CheckoutOf = () => undefined,
  /** A machine whose Projects view is still being read: shown as checking, and not picked until it is known. */
  loading: (machineId: string) => boolean = () => false,
  /** Why a machine can't take the project's tasks now (machineWait), which the menu says. */
  waitOf: (machineId: string) => MachineWait | null = () => null,
  /**
   * `epicRunOn`: the task is in an epic with a choice of its own, which its default follows. `epic`: the menu is an
   * epic's, for its tasks, which has no "no machine". `value`: the choice as it is, which Several machines… names when
   * it is a list.
   */
  scope: { epicRunOn?: string | null | undefined; epic?: boolean; task?: boolean; value?: string | null } = {},
): RunOnOption[] {
  const fromEpic = !scope.epic && !!scope.epicRunOn && scope.epicRunOn !== RUN_HERE;
  const fallback = choiceName(fromEpic ? scope.epicRunOn : project?.runOn, machines);
  // A folder on a machine is worked on there only: no other machine, no Any machine, and no "no machine" to choose.
  const folderOn = project?.onMachine?.machineId ?? null;
  if (folderOn) {
    const all = runOnOptions({ ...project!, onMachine: null }, machines, checkoutOf, loading, waitOf, scope);
    return all.flatMap((option): RunOnOption[] => {
      if (option.value === RUN_HERE || option.value === ANY_MACHINE || option.several) return [];
      if (option.value === null || option.value === folderOn) return [option];
      return [{ ...option, detail: OTHER_MACHINES_FOLDER, disabled: true, group: "waiting", needsSetUp: false }];
    });
  }
  const list = machineListOf(scope.value);
  const leftOut = machines.filter((m) => m.takesWork === "picked").map((m) => m.name);
  return [
    {
      value: null,
      label: fromEpic ? "Epic's choice" : "Project default",
      detail: fallback ?? "None set",
      disabled: false,
      needsSetUp: false,
    },
    ...(scope.epic
      ? []
      : [
          {
            value: RUN_HERE,
            label: "No machine",
            // A task's "no machine" holds even once the project has a default; Project default would follow it.
            detail: scope.task ? "Even if the project has a default" : "Stays on the board until you choose one",
            disabled: false,
            needsSetUp: false,
          },
        ]),
    {
      value: ANY_MACHINE,
      label: "Any machine",
      detail: "Picked when it starts",
      disabled: false,
      needsSetUp: false,
      ...(leftOut.length > 0 ? { note: `Leaves out ${namesOf(leftOut)} (only tasks you pick it for)` } : {}),
    },
    // With one machine there is nothing to choose among, but a list saved before still has to show.
    ...(machines.length > 1 || list
      ? [
          {
            value: SEVERAL_MACHINES,
            label: "Several machines…",
            detail: list ? machineListText(list, machines, { full: true }) : "Only some, or any but some",
            disabled: false,
            needsSetUp: false,
            several: true as const,
          },
        ]
      : []),
    ...machines.map((machine): RunOnOption => {
      const checkout = checkoutOf(machine.id);
      const wait = waitOf(machine.id);
      const notSetUp =
        checkout?.state === "not-set-up" || checkout?.state === "missing" || wait?.reason === "not-set-up";
      const known = {
        ...(notSetUp ? { notSetUp: true as const } : {}),
        ...(!notSetUp && !checkout && loading(machine.id) ? { checking: true as const } : {}),
      };
      // An epic's menu sets nothing up, so it says only what `waitOf` does.
      const state = machineOptionOf(machineOffline(machine), scope.epic ? undefined : checkout);
      if (!scope.epic && state.state === "unknown" && loading(machine.id)) {
        return {
          value: machine.id,
          label: machine.name,
          detail: "Checking…",
          disabled: true,
          machine,
          state,
          group: "ready",
          needsSetUp: false,
          ...known,
          ...noteOf(machine),
        };
      }
      const detail = machineDetail(machine, state);
      return {
        value: machine.id,
        label: machine.name,
        // Set up is offered by its own detail; anything else in the way is said with what it costs: the wait.
        detail: wait && state.state !== "not-set-up" ? `${WAIT_DETAIL[wait.reason]}${TASKS_WAIT}` : detail,
        // The task goes nowhere until it starts, so it can be set to a machine that is away.
        disabled: false,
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
        ...known,
      };
    }),
  ];
}

/** The value of the menu's Several machines…, which opens the chooser: never saved. */
const SEVERAL_MACHINES = "several";

/** Whether the menu ticks an option for `value`, the choice as it is. */
export const isChosen = (option: Pick<RunOnOption, "value" | "several">, value: string | null): boolean =>
  option.several ? machineListOf(value) !== null : option.value === value;

const namesOf = (names: readonly string[]): string =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** A machine in the chooser of several, with what stands in its way. */
export interface SeveralRow {
  id: string;
  name: string;
  detail: string | null;
  note?: string;
  /** Known not to be set up for the project: a list of such machines only is refused, but an automation's. */
  notSetUp: boolean;
  /** Whether it is set up there is still being read. */
  checking: boolean;
  tone: "ready" | "warning" | "off";
}

/** The chooser's machines, in the board's order, from the menu's options. */
export function severalRows(options: readonly RunOnOption[], mode: MachineList["mode"]): SeveralRow[] {
  return options.flatMap((o): SeveralRow[] => {
    if (!o.machine) return [];
    const leftOut = mode === "except" && o.machine.takesWork === "picked";
    const reason = o.needsSetUp
      ? withoutSetUp(o.detail)
      : o.group === "ready"
        ? null
        : o.detail.replace(TASKS_WAIT, "");
    // Said also of a machine whose menu line says something else, or nothing: a list of such machines is refused, but an automation's.
    const why = o.checking ? "Checking…" : (reason ?? (o.notSetUp ? WAIT_DETAIL["not-set-up"] : null));
    return [
      {
        id: o.machine.id,
        name: o.machine.name,
        detail: leftOut ? "Left out already: only takes tasks you pick it for" : why,
        ...(o.note ? { note: o.note } : {}),
        notSetUp: !!o.notSetUp,
        checking: !!o.checking,
        tone: o.group === "offline" || o.checking ? "off" : o.group === "ready" && !o.notSetUp ? "ready" : "warning",
      },
    ];
  });
}

/** What the chooser opens on: the list as it is, or the one machine chosen now under Only these. */
export function severalStart(
  value: string | null,
  machines: ReadonlyArray<Pick<Machine, "id">>,
): { mode: MachineList["mode"]; only: string[]; except: string[]; removed: number } {
  const list = machineListOf(value);
  const known = (id: string) => machines.some((m) => m.id === id);
  if (!list) return { mode: "only", only: value && known(value) ? [value] : [], except: [], removed: 0 };
  const ids = list.ids.filter(known);
  const removed = list.ids.length - ids.length;
  return list.mode === "only"
    ? { mode: "only", only: ids, except: [], removed }
    : { mode: "except", only: [], except: ids, removed };
}

/**
 * What the chooser's ticks save as, how that reads, and why they can't be saved. One machine under Only these is that
 * machine, as the board saves it too.
 */
export function severalChoice(
  mode: MachineList["mode"],
  ticked: ReadonlySet<string>,
  rows: readonly SeveralRow[],
  /** Whether it can be saved with the project on none of them: an automation's can, as one machine alone can. */
  unsetUp = false,
): { value: string; line: string; blocked: boolean } {
  const picked = rows.filter((row) => ticked.has(row.id));
  const ids = picked.map((row) => row.id);
  const value = mode === "only" && ids.length === 1 ? ids[0]! : machineListValue(mode, ids);
  const blocked = (line: string) => ({ value, line, blocked: true });
  if (ids.length === 0)
    return blocked(mode === "only" ? "Tick the machines to use." : "Tick the machines to leave out.");
  if (mode === "except" && ids.length === rows.length) return blocked("That leaves no machine to run on.");
  if (mode === "only" && !unsetUp && picked.every((row) => row.notSetUp)) {
    return blocked(
      ids.length === 1
        ? `The project isn't set up on ${picked[0]!.name}. Tick one where it is, too.`
        : "The project isn't set up on any of these. Tick one where it is, too.",
    );
  }
  // One of them may turn out to have it, or none.
  if (mode === "only" && !unsetUp && picked.every((row) => row.notSetUp || row.checking)) {
    return blocked("Checking whether the project is set up there…");
  }
  const phrase = machineListPhrase({ mode, ids }, rows);
  if (mode === "except") return { value, line: `Runs on ${phrase}. Ones you add later count too.`, blocked: false };
  return { value, line: `Runs on ${phrase}.`, blocked: false };
}

const TASKS_WAIT = " · tasks wait for it";

const noteOf = (machine: MachineLike): { note?: string } => (machine.note ? { note: machine.note } : {});

/** What is said beside a Set up… button: why the project isn't set up there, or null when there is nothing to add. */
export const setUpReason = (detail: string): string | null =>
  detail === "Set up…" ? null : detail.replace(/ · Set up…$/, "");

/** A machine's detail without its Set up… prompt, for where it can't be set up from: why it isn't ready. */
const withoutSetUp = (detail: string): string => setUpReason(detail) ?? WAIT_DETAIL["not-set-up"];

const WAIT_DETAIL: Record<MachineWait["reason"], string> = {
  "not-taking-work": "Takes no new work",
  offline: "Offline",
  update: "Needs an update",
  "not-set-up": "Not set up",
  "signed-out": "No agent signed in",
  t3: "T3 Code can't start threads there",
  "no-provider": "No provider switched on",
  updating: "Waits for Cortex's update",
};

/** What stops the server from putting a task on a machine now; the other waits only keep it from starting there. */
const STOPS_PLACING: ReadonlySet<MachineWait["reason"]> = new Set([
  "not-taking-work",
  "offline",
  "update",
  "not-set-up",
]);

/**
 * The menu for a task that started with no machine (canPlaceNow): the machines alone, since it goes to the one picked
 * now, each that can't have it now off with why. Set up isn't offered: its clone would put the task there much later.
 */
export function placeOptions(
  project: RunOnProject | undefined,
  machines: readonly MachineLike[],
  checkoutOf: CheckoutOf = () => undefined,
  loading: (machineId: string) => boolean = () => false,
  waitOf: (machineId: string) => MachineWait | null = () => null,
): RunOnOption[] {
  return runOnOptions(project, machines, checkoutOf, loading, waitOf).flatMap((o): RunOnOption[] => {
    if (!o.machine) return [];
    if (o.disabled) return [o];
    if (o.needsSetUp) return [{ ...o, detail: withoutSetUp(o.detail), disabled: true, needsSetUp: false }];
    if (o.group === "offline") return [{ ...o, disabled: true }];
    const wait = waitOf(o.machine.id);
    if (!wait) return [o];
    const why = WAIT_DETAIL[wait.reason];
    if (STOPS_PLACING.has(wait.reason)) return [{ ...o, detail: why, disabled: true }];
    return [{ ...o, detail: `${why} · no agent starts there yet` }];
  });
}

/** What the Run on menu was opened on, kept until it is opened again: a pick means what the user saw then. */
export interface RunOnMenuOpened {
  /** For a started task no machine has (canPlaceNow): a pick puts it there at once. */
  placing: boolean;
  /** The task's version to approve, if it needed one. */
  version: string | null | undefined;
}

/**
 * What a pick from the menu sends. Only one from a menu opened to place the task starts and approves it: from any other,
 * a task an agent started meanwhile is refused.
 */
export function runOnPick(
  opened: RunOnMenuOpened,
  runOn: string | null,
  versionNow: string | null | undefined,
): SetRunOnInput {
  if (!opened.placing) return { runOn };
  const approving = approvingFrom(opened.version, versionNow);
  return { runOn, handOver: true, ...(approving ? { approving } : {}) };
}

/** The panel's chip for a task that started with no machine (canPlaceNow), before one is picked. */
export function placeNowTitle(placement: Placement): string {
  const ran = placement.state === "ran" ? ` It ran on ${placement.machineName} before.` : "";
  return `Started, but on no machine.${ran} Pick one and the task goes there now.`;
}

const GROUP_LABELS: Record<RunOnGroup, string> = {
  ready: "Ready",
  "set-up": "Needs setting up",
  waiting: "Can't start tasks now",
  offline: "Can't be reached",
};

/**
 * The menu in its parts: the project default, no machine and Any machine first, then machines under Ready, Needs setting up, Can't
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

/** The chip before the task starts, with a short text for a phone, where the header has no room for the sentence. */
export function runOnChipText(
  placement: Placement,
  /** Set while the chosen machine can't take the task (machineNeed). */
  waiting = false,
): { full: string; short: string } {
  if (waiting && placement.state === "will") {
    return { full: `Waiting for ${placement.machine.name}`, short: placement.machine.name };
  }
  if (placement.state === "any" && placement.list) {
    const { list } = placement;
    const full = waiting || list.empty ? waitingForList(list) : `Run on ${onList(list)}`;
    return { full, short: list.short };
  }
  if (waiting && placement.state === "any") return { full: "Waiting for a machine", short: "Any" };
  if (placement.state === "any") return { full: "Run on any machine", short: "Any" };
  if (placement.state === "will" && placement.picked) {
    return { full: `Going to ${placement.machine.name}`, short: placement.machine.name };
  }
  return placement.state === "will"
    ? { full: `Run on ${placement.machine.name}`, short: placement.machine.name }
    : { full: "Run on", short: "Run on" };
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
  return runOnOptions(project, machines, checkoutOf, loading).flatMap((o) => {
    if (!o.machine || o.machine.id === task.hold!.machineId) return [];
    // Unlike a choice saved for later, the task goes now: a machine that is away can't have it.
    const away = o.state?.state === "offline" || o.state?.state === "unavailable";
    // Set up is done in the machine's own menu: this popover has no room for it.
    const disabledReason = o.disabled || o.needsSetUp || away ? withoutSetUp(o.detail) : null;
    return [{ machineId: o.machine.id, name: o.machine.name, disabledReason }];
  });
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
  return placement.offline ? `${placement.machineName} · offline` : `On ${placement.machineName}`;
}

/** The panel's line once the task is back from its machine. */
export function ranLabel(placement: Extract<Placement, { state: "ran" }>): string {
  return `Ran on ${placement.machineName}`;
}

/** The sentence a hover or the card's number shows. */
export function placementTitle(placement: Placement, now = Date.now()): string | null {
  const title = placementWords(placement, now);
  // A held task's words say it themselves.
  return placement.state === "will" && placementOffline(placement)
    ? `${title} ${placement.machine.name} can't be reached now.`
    : title;
}

function placementWords(placement: Placement, now: number): string | null {
  switch (placement.state) {
    case "here":
      return null;
    case "any":
      if (placement.list?.empty) {
        const whose =
          placement.source === "epic" || placement.source === "project" ? `its ${placement.source}'s` : "its";
        return `Every machine on ${whose} list has been removed. It waits until you choose others.`;
      }
      if (placement.list) {
        return (
          `Runs on ${placement.list.phrase}${whoseChoice(placement.source)}: when Sail or a session starts it, the ` +
          `board picks a ready one with room, and the task goes there. Until then it stays on this board.`
        );
      }
      return (
        `Runs on any machine${whoseChoice(placement.source)}: when Sail or a session starts it, the board picks a ` +
        `ready machine with room, and the task goes there. Until then it stays on this board.`
      );
    case "will": {
      const name = placement.machine.name;
      if (placement.picked) {
        const why = placement.reason ? ` (${placement.reason})` : "";
        return `Going to ${name}: the board picked it to run this task${why}, and hands it over now.`;
      }
      if (placement.folder) {
        return `Runs on ${name}, where its project's folder is: it goes there when Sail or a session starts it, and to no other machine. Until then it stays on this board.`;
      }
      return `Runs on ${name}${whoseChoice(placement.source)}: it goes there when Sail or a session starts it. Until then it stays on this board, and you can choose another machine.`;
    }
    case "ran":
      return `Ran on ${placement.machineName}. It's back on this board now.`;
    case "held": {
      const name = placement.machineName;
      const head = placement.offline
        ? `${name} runs this task but ${sinceText(placement.machine?.lastSeenAt ?? null, now)}. Its work waits for it; the task is still changed here.`
        : `${name} runs this task: its work goes there, and every change to it is made here.`;
      const picked = placement.pickedWhy ? ` The board picked it: ${placement.pickedWhy}.` : "";
      return `${head}${picked}`;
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

/**
 * While a task waits for a machine it moved from (fleet.md#the-start-lease): "Moving to laptop when engine answers, or
 * at 10:42", or, held by no machine, "Waiting for engine to let it go, or until 10:42". Null once that time has passed.
 */
export function movingText(task: Pick<TaskSummary, "hold" | "moving">, now = Date.now()): string | null {
  const moving = task.moving;
  if (!moving) return null;
  const until = new Date(moving.until);
  if (!(until.getTime() > now)) return null;
  const at = until.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return task.hold
    ? `Moving to ${task.hold.machineName} when ${moving.fromName} answers, or at ${at}`
    : `Waiting for ${moving.fromName} to let it go, or until ${at}`;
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
 * The machine a thread or session started on the task now runs on: the one that holds it, or the one a Backlog or
 * Planned task is handed to at launch (ADR 0020), or on Any machine the one the board would pick now (`preview`; the launch picks again
 * as it starts, ADR 0039). Null when it starts on this machine, or no machine can take it. Its T3 Code entry follows
 * that machine's (useHeldT3Entry).
 */
export function sessionMachine(
  placement: Placement,
  preview?: MachinePick | null,
): { machineId: string; machineName: string } | null {
  if (placement.state === "held") return { machineId: placement.machineId, machineName: placement.machineName };
  if (placement.state === "will") {
    return { machineId: placement.machine.id, machineName: placement.machine.name };
  }
  if (placement.state === "any" && preview && preview.machineId !== null) {
    return { machineId: preview.machineId, machineName: preview.name };
  }
  return null;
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

/**
 * Why Set up, opened from a Run on menu, can't show the project's folder on the machine yet: the machine's projects
 * couldn't be read (`error`), or were read without this one (`missing`). Both null while it is still being asked.
 */
export function setUpProblem(
  read: { data?: { blocked: string | null } | undefined; error: Error | null },
  machine: string,
  project: string,
): { error: string | null; missing: string | null } {
  // A failed Try again keeps the data from before it, so the error comes first.
  if (read.error) return { error: read.error.message, missing: null };
  if (read.data) {
    return {
      error: null,
      missing: read.data.blocked ?? `${machine} has nothing to set up for ${project}. It may have only just been added`,
    };
  }
  return { error: null, missing: null };
}

/**
 * What picking a machine in a Run on menu does. `forget`: drops a choice still waiting for a clone here. `next`: opens
 * Set up (the choice is saved once the folder is set), saves the choice, or finds it is the current one already.
 * The current machine picked again always drops the waiting choice, and opens Set up when it needs it; another machine
 * that needs it leaves the waiting choice until its own is made, as Cancel keeps things as they were.
 */
export function pickOutcome(
  option: Pick<RunOnOption, "value" | "needsSetUp">,
  current: string | null,
): { forget: boolean; next: "set-up" | "save" | "current" } {
  const again = option.value === current;
  if (option.needsSetUp) return { forget: again, next: "set-up" };
  return { forget: true, next: again ? "current" : "save" };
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

// Moving a started task (ADR 0020): a session that writes code, started from the hand-off window on another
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
): boolean {
  return writesCode && movesForCode(task) && runsOnMachines(project) && machines.some(machineUsable);
}

/** The strip's value for where the task's code is now: the machine that holds it, or `here`. */
export function codeValueOf(task: Pick<TaskSummary, "hold">): string {
  return codeMachineOf(task) ?? RUN_HERE;
}

/**
 * The move menu: the machines under Ready, Needs setting up and Can't be reached. The one with the code says so; the
 * others say they move the task. A machine the project isn't set up on can't be picked here: a started task isn't
 * handed to a machine without its folder.
 */
export function moveOptions(
  task: Pick<TaskSummary, "hold">,
  taskNumber: string,
  project: RunOnProject | undefined,
  machines: readonly MachineLike[],
  checkoutOf: CheckoutOf = () => undefined,
  loading: (machineId: string) => boolean = () => false,
): RunOnOption[] {
  const code = codeValueOf(task);
  return (
    runOnOptions(project, machines, checkoutOf, loading)
      // A move goes to a machine you name: not to the server, which runs nothing, and not to Any machine, a choice for
      // where a task starts.
      .filter((o) => o.machine !== undefined)
      .map((o): RunOnOption => {
        if (o.value === code) {
          // Not its folder (set in the folder's type), but where the code is now.
          const { state: _folder, ...rest } = o;
          return { ...rest, detail: `Has ${taskNumber}'s code now`, disabled: false, needsSetUp: false };
        }
        if (o.needsSetUp) return { ...o, detail: withoutSetUp(o.detail), disabled: true, needsSetUp: false };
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
 * The branch a moved session starts from by default: the task's branch as its links name it (an open PR's head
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
 * checkout hasn't fetched it. The new machine fetches origin before it makes the worktree.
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
/** Whose choice a task follows, after its machine: nothing for its own. */
const whoseChoice = (source: RunOnSource | undefined): string =>
  source === "epic" ? ", as its epic says" : source === "project" ? ", as its project says" : "";

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** A machine's tasks at once after one press of − or +, held to what the board takes (SailLimits.maxConcurrent). */
export const stepLimit = (current: number, by: 1 | -1): number =>
  Math.min(MACHINE_LIMIT_MAX, Math.max(1, current + by));
export const MACHINE_LIMIT_MAX = 10;

/** The PR flags a machine can fix and the server can't. */
const STUCK_PR_FLAGS: ReadonlySet<string> = new Set(["pr_conflict", "pr_checks_failing"]);

/**
 * A task nobody holds whose PR is stuck on a conflict or failing checks: the server merges but can't
 * fix, so its row offers to hand the task to a machine, whose Sail and agents can (fleet.md#choosing-a-machine-on-cortex).
 * Never done by itself. The machines that can take it now, the one it is set to run on first; null when there is
 * nothing to offer.
 */
export function stuckPrHandOver(
  task: RunOnTask & Pick<TaskSummary, "attention">,
  project: (RunOnProject & Pick<Project, "id" | "title">) | undefined,
  machines: readonly Machine[],
  providersInUse?: readonly ProviderId[],
): Machine[] | null {
  if (task.hold || !project || !runsOnMachines(project)) return null;
  if (task.kind === "epic" || task.manual || task.archivedAt || task.status === "done") return null;
  if (!task.attention.some((a) => STUCK_PR_FLAGS.has(a.kind))) return null;
  const ready = machines.filter(
    (m) =>
      m.connection === "connected" &&
      !machineWait(m, { repository: null, ...project }, providersInUse, taskTarget(task)),
  );
  const { machineId, list } = resolveRunOn(
    task.runOn,
    project.runOn,
    (id) => machines.some((m) => m.id === id),
    task.epicRunOn,
  );
  const chosen = (id: string) => (list ? listAllows(list, id) : id === machineId);
  const ordered = [...ready.filter((m) => chosen(m.id)), ...ready.filter((m) => !chosen(m.id))];
  return ordered.length > 0 ? ordered : null;
}

/** Whether a flag is one stuckPrHandOver offers a machine for. */
export const offersHandOver = (kind: string): boolean => STUCK_PR_FLAGS.has(kind);

/**
 * The task panel's note while the machine holding the task can't be reached: what that means, how to go on without it,
 * and whether to offer Try now. An archived board refuses the check and every reassignment, so it offers neither.
 */
export function offlineNote(
  placement: Extract<Placement, { state: "held" }>,
  { archived }: { archived: boolean },
): { text: string; retry: boolean } {
  const means = "Its agent carries on there.";
  const without =
    placement.disconnected && !archived ? " To go on without it, reassign the task or take it back above." : "";
  return { text: `${means}${without}`, retry: !archived };
}
