import {
  ANY_MACHINE,
  machineWait,
  RUN_HERE,
  taskLabel,
  type Machine,
  type Project,
  type SailMachine,
  type TaskSummary,
} from "@repo/contracts";
import {
  ArrowRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ClockIcon,
  HistoryIcon,
  LaptopIcon,
  LockIcon,
  MinusIcon,
  PlusIcon,
  ServerIcon,
  ServerCogIcon,
  SparklesIcon,
  Undo2Icon,
  WifiOffIcon,
} from "lucide-react";
import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { ComposerControl } from "~/components/handoff/T3LaunchPickers";
import { MACHINE_FILL, MACHINE_INK } from "~/components/sessions/machineTone";
import { Button } from "~/components/ui/button";
import { Menu, MenuGroup, MenuGroupLabel, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { Spinner } from "~/components/ui/spinner";
import { formatElapsedDurationLabel } from "~/lib/timestampFormat";
import { cn } from "~/lib/utils";
import { useCheckMachine, useMachineProjects, useFleet, useProjectCheckouts } from "~/state/fleet";
import { useSailMachines, useUpdateMachineLimits } from "~/state/sailFleet";
import { useCancelHeldIntent, useHandOver, usePullBack, useReassign, useSetRunOn } from "~/state/mutations";
import { useReadOnly } from "~/state/connection";
import { useBoard, useInCloud, useMachinePickPreview, useTaskActiveRun } from "~/state/queries";
import {
  anyMachineNeed,
  epicRunOnChipText,
  anyPreviewText,
  canChooseRunOn,
  canMoveForSession,
  codeValueOf,
  moveOptions,
  heldLabel,
  intentText,
  handOverTo,
  heldSinceText,
  machineNeed,
  machineUsable,
  stuckPrHandOver,
  MACHINE_LIMIT_MAX,
  placementOf,
  ranLabel,
  reassignOptions,
  reassignText,
  placementTitle,
  runOnChipText,
  runOnGroups,
  runOnMenuLabel,
  runOnOptions,
  sinceText,
  stepLimit,
  stripShowsMachine,
  machineNumberParts,
  withFolder,
  type Placement,
  type RunOnOption,
} from "./runOn.logic";
import { useRunOnSetUp } from "./RunOnSetUp";

// Where a task runs (docs/features/fleet.md#choosing-the-machine): the chip in the task panel's header,
// the control in the hand-off window, the card's number and the callout for a machine that can't be reached.

type RunOnTask = Pick<
  TaskSummary,
  "id" | "number" | "numberPrefix" | "projectId" | "kind" | "manual" | "archivedAt" | "status" | "runOn" | "hold"
> &
  Partial<Pick<TaskSummary, "ranOn" | "epicRunOn" | "machinePick">>;

const NO_MACHINES: Machine[] = [];

/**
 * The folder the task works in where it runs: its project's checkout on the machine, as the machine last reported
 * it (#202), or the project's folder here. Null while unknown.
 */
function useRunFolder(
  placement: Placement,
  projectId: string,
  project: Pick<Project, "workspaceRoot"> | undefined,
): string | null {
  const machineId =
    placement.state === "will" ? placement.machine.id : placement.state === "held" ? placement.machineId : null;
  const projects = useMachineProjects(machineId);
  if (!machineId) return project?.workspaceRoot ?? null;
  const view = projects.data?.projects.find((p) => p.projectId === projectId);
  return view && view.state !== "unknown" ? view.path : null;
}

/** The machines, the task's project and where the task is, read from the live queries. */
export function useRunOn(task: RunOnTask, projectOverride?: Pick<Project, "workspaceRoot" | "runOn" | "repository">) {
  const machines = useFleet().data?.machines ?? NO_MACHINES;
  const boardProject = useBoard().data?.projects.find((p) => p.id === task.projectId);
  const project = projectOverride ?? boardProject;
  const inCloud = useInCloud();
  return {
    machines,
    project,
    placement: placementOf(task, project, machines, inCloud),
    choosable: canChooseRunOn(task, project, machines, inCloud),
  };
}

const MACHINE_ICON = {
  here: LaptopIcon,
  machine: ServerIcon,
  any: ServerCogIcon,
  project: SparklesIcon,
} as const;

function OptionIcon({ option, selected }: { option: RunOnOption; selected: boolean }) {
  if (selected) return <CheckIcon className="size-4 text-primary" />;
  const Icon =
    option.value === null
      ? MACHINE_ICON.project
      : option.value === ANY_MACHINE
        ? MACHINE_ICON.any
        : option.machine
          ? MACHINE_ICON.machine
          : MACHINE_ICON.here;
  return <Icon className="size-4 text-muted-foreground" />;
}

/**
 * The menu's items: the project default and this machine, then the machines under Ready, Needs setting up and Can't
 * be reached, the current one ticked. A machine under Needs setting up opens Set up (`onPick` gets the whole option).
 */
export function RunOnItems({
  options,
  value,
  onPick,
  label = "Run on",
}: {
  options: RunOnOption[];
  value: string | null;
  onPick: (option: RunOnOption) => void;
  /** The first part's heading: "Run on" for a task, "Runs on" for a project. */
  label?: string;
}) {
  return (
    <>
      {runOnGroups(options).map((group, i) => (
        <MenuGroup key={group.label ?? "run-on"}>
          {i > 0 ? <MenuSeparator /> : null}
          <MenuGroupLabel>{group.label ?? label}</MenuGroupLabel>
          {group.options.map((option) => (
            <MenuItem
              key={option.value ?? "default"}
              disabled={option.disabled && option.value !== value}
              onClick={() => onPick(option)}
              className="items-start"
            >
              <OptionIcon option={option} selected={option.value === value} />
              <span className="flex min-w-0 flex-col">
                <span className="flex items-center gap-1.5">
                  {option.label}
                  {option.machine ? (
                    <span
                      aria-hidden
                      className={cn(
                        "size-1.5 rounded-full",
                        option.disabled || option.group === "offline"
                          ? "bg-muted-foreground/50"
                          : option.group === "waiting"
                            ? "bg-warning"
                            : "bg-success",
                      )}
                    />
                  ) : null}
                </span>
                <span
                  className={cn(
                    "text-xs",
                    option.needsSetUp ? "text-warning-foreground" : "text-muted-foreground",
                    // A folder may break anywhere; words don't.
                    option.group === "ready" && option.state?.state === "ready" && option.state.folder
                      ? "font-mono text-[11px] break-all"
                      : "wrap-break-word",
                  )}
                >
                  {option.detail}
                </span>
                {option.note ? <span className="text-xs text-foreground/75">{option.note}</span> : null}
              </span>
            </MenuItem>
          ))}
        </MenuGroup>
      ))}
    </>
  );
}

/** Why each machine can't take the project's tasks now, from the fleet's last word of it. */
export function useMachineWaits(projectId: string | undefined) {
  const fleet = useFleet().data;
  const project = useBoard().data?.projects.find((p) => p.id === projectId);
  return (machineId: string) => {
    const machine = fleet?.machines.find((m) => m.id === machineId);
    return machine ? machineWait(machine, project ?? null, fleet?.providersInUse) : null;
  };
}

/**
 * What a cloud board's Planned task needs of a machine before it can start (machineNeed); null for nothing. On Any
 * machine, the board's pick preview says whether some machine can take it now (anyMachineNeed).
 */
export function useMachineNeed(task: RunOnTask) {
  const fleet = useFleet().data;
  const project = useBoard().data?.projects.find((p) => p.id === task.projectId);
  const inCloud = useInCloud();
  const placement = fleet ? placementOf(task, project, fleet.machines, inCloud) : null;
  const onAny = inCloud && task.status === "planned" && placement?.state === "any";
  const preview = useMachinePickPreview(task.id, onAny);
  if (!fleet) return null;
  return (
    machineNeed(task, project, fleet.machines, inCloud, fleet.providersInUse) ??
    anyMachineNeed(task, project, fleet.machines, inCloud, preview.data)
  );
}

/**
 * Under the machines of a cloud board's menu: how many of its tasks each runs at once, changed in place. The same
 * limit as the machine's card in Settings, Fleet. The menu stays open, so − and + can be pressed again.
 */
function MachineLimitItems() {
  const machines = useSailMachines().data;
  if (!machines?.length) return null;
  return (
    <MenuGroup>
      <MenuSeparator />
      <MenuGroupLabel>Tasks at once</MenuGroupLabel>
      {machines.map((machine) => (
        <MachineLimitItem key={machine.id} machine={machine} />
      ))}
    </MenuGroup>
  );
}

function MachineLimitItem({ machine }: { machine: SailMachine }) {
  const save = useUpdateMachineLimits(machine.id);
  const value = machine.limits.maxConcurrent;
  const step = (by: 1 | -1) => save.mutate({ maxConcurrent: stepLimit(value, by) });
  const button = "size-8 min-h-0 shrink-0 justify-center p-0 sm:size-6 sm:min-h-0";
  return (
    <div className="flex items-center gap-1 py-0.5 ps-2 pe-1 text-sm">
      <span className="min-w-0 flex-1 truncate">{machine.name}</span>
      <MenuItem
        closeOnClick={false}
        disabled={save.isPending || value <= 1}
        aria-label={`Fewer tasks at once on ${machine.name}`}
        className={button}
        onClick={() => step(-1)}
      >
        <MinusIcon className="size-3.5" />
      </MenuItem>
      <span className="w-5 text-center tabular-nums" aria-label={`${machine.name} runs ${value} at once`}>
        {value}
      </span>
      <MenuItem
        closeOnClick={false}
        disabled={save.isPending || value >= MACHINE_LIMIT_MAX}
        aria-label={`More tasks at once on ${machine.name}`}
        className={button}
        onClick={() => step(1)}
      >
        <PlusIcon className="size-3.5" />
      </MenuItem>
    </div>
  );
}

/** In the panel of a cloud board's Planned task: it needs a machine chosen, or waits for the one it runs on. */
export function MachineNeedCallout({ task }: { task: RunOnTask & Pick<TaskSummary, "attention"> }) {
  const need = useMachineNeed(task);
  // With Sail on for the task, its Needs attention flag says it already.
  if (!need || (need.kind === "choose" && task.attention.some((a) => a.kind === "choose_machine"))) return null;
  const Icon = need.kind === "choose" ? ServerIcon : ClockIcon;
  return (
    <div className="shrink-0 px-3 pt-2">
      <div
        role="status"
        className="flex items-start gap-2 rounded-lg bg-muted/60 px-3 py-2 text-xs leading-relaxed text-foreground/85"
      >
        <Icon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
        <p>
          <span className="font-medium text-foreground">{need.title}.</span> {need.detail}
        </p>
      </div>
    </div>
  );
}

/**
 * On a stuck PR's flag (stuckPrHandOver): Hand to the machine the task is set to run on, or a pick of the ones that
 * can take it. Only when the user asks: the server never hands a task over for this by itself.
 */
export function StuckHandOverButton({ task }: { task: RunOnTask & Pick<TaskSummary, "id" | "attention" | "gate"> }) {
  const fleet = useFleet().data;
  const project = useBoard().data?.projects.find((p) => p.id === task.projectId);
  const inCloud = useInCloud();
  const handOver = useHandOver(task.id);
  const readOnly = useReadOnly();
  const machines = fleet ? stuckPrHandOver(task, project, fleet.machines, inCloud, fleet.providersInUse) : null;
  if (!machines || readOnly) return null;
  const give = (machineId: string) => handOver.mutate({ machineId, approving: task.gate?.version ?? undefined });
  const title = "The server can merge this but not fix it: a machine's agents can.";
  const [machine] = machines;
  if (machine && machines.length === 1) {
    return (
      <Button size="xs" variant="outline" title={title} disabled={handOver.isPending} onClick={() => give(machine.id)}>
        {handOver.isPending ? <Spinner size="xs" /> : null}
        Hand to {machine.name}
      </Button>
    );
  }
  return (
    <Menu>
      <MenuTrigger render={<Button size="xs" variant="outline" title={title} disabled={handOver.isPending} />}>
        {handOver.isPending ? <Spinner size="xs" /> : null}
        Hand to a machine
      </MenuTrigger>
      <MenuPopup align="end">
        {machines.map((m) => (
          <MenuItem key={m.id} onClick={() => give(m.id)}>
            <ServerIcon aria-hidden className="size-3.5" />
            {m.name}
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}

/** A card's line for the same: "Choose a machine", or "Waiting for engine". */
export function MachineNeedLine({ task }: { task: RunOnTask }) {
  const need = useMachineNeed(task);
  if (!need) return null;
  const Icon = need.kind === "choose" ? ServerIcon : ClockIcon;
  return (
    <p title={need.detail} className="flex min-w-0 items-center gap-1 text-2xs text-muted-foreground">
      <Icon aria-hidden className="size-3 shrink-0" />
      <span className="truncate">{need.title}</span>
    </p>
  );
}

/** The menu's options for the task's project, with each machine's checkout of it, and Set up for one without. */
function useTaskRunOnMenu(
  task: RunOnTask,
  project: Pick<Project, "workspaceRoot" | "runOn" | "repository"> | undefined,
  machines: Machine[],
  choosable: boolean,
  /** The panel's pick hands the task over at once; the hand-off window's is only saved, and its launch does (ADR 0023). */
  handOver: boolean,
) {
  const label = taskLabel(task);
  const inCloud = useInCloud();
  const setRunOn = useSetRunOn(task.id, {
    handOver,
    ...(handOver ? { errorTitle: inCloud ? `${label}'s machine wasn't changed` : `${label} wasn't handed over` } : {}),
  });
  // Each machine's Projects view is read once the pointer or focus reaches the chip, not by every open panel: it
  // refetches on each fleet.changed, and the server reads every project's remote for it.
  const [warm, setWarm] = useState(false);
  const { checkoutOf, loading } = useProjectCheckouts(
    task.projectId,
    machines.filter(machineUsable).map((m) => m.id),
    choosable && warm,
  );
  const waitOf = useMachineWaits(task.projectId);
  const options = runOnOptions(project, machines, checkoutOf, loading, inCloud, waitOf, { epicRunOn: task.epicRunOn });
  const value = task.runOn ?? null;
  const current = options.find((o) => o.value === value)?.label ?? "Project default";
  const setUp = useRunOnSetUp({
    projectId: task.projectId,
    target: { kind: "task", taskId: task.id, label, handOver: handOver && !inCloud },
    current,
    apply: (machineId) => setRunOn.mutate(machineId),
  });
  const onPick = (option: RunOnOption) => {
    if (setUp.pick(option)) return;
    setUp.chose();
    setRunOn.mutate(option.value);
  };
  const warmUp = () => setWarm(true);
  return {
    options,
    value,
    onPick,
    dialog: setUp.dialog,
    pending: setRunOn.isPending,
    /** The machine a pick is handing the task to right now. */
    handingTo:
      handOver && !inCloud && setRunOn.isPending ? handOverTo(setRunOn.variables ?? null, project, machines) : null,
    triggerProps: { onPointerEnter: warmUp, onFocus: warmUp },
    onOpenChange: (open: boolean) => open && warmUp(),
  };
}

/**
 * The task panel's chip beside Status. Before the task starts it picks where it runs; once a machine holds it, it
 * says so (with the edits waiting, or that the machine can't be reached) and its popover offers Pull back. Nothing
 * on a board with no machine, or for a task that runs here and can't be pointed elsewhere.
 */
export function RunOnChip({ task }: { task: RunOnTask }) {
  const { machines, project, placement, choosable } = useRunOn(task);
  const menu = useTaskRunOnMenu(task, project, machines, choosable, true);
  const folder = useRunFolder(placement, task.projectId, project);
  const inCloud = useInCloud();
  const need = useMachineNeed(task);
  if (placement.state === "held") return <HeldChip task={task} placement={placement} folder={folder} />;
  if (placement.state === "ran" && !choosable) {
    // History, not a control: nothing goes on there any more, so nothing to click.
    return (
      <span
        title={placementTitle(placement) ?? undefined}
        className="inline-flex h-6 shrink-0 items-center gap-1 px-1 text-xs text-muted-foreground [&_svg]:size-3.5 [&_svg]:shrink-0"
      >
        <HistoryIcon aria-hidden />
        {ranLabel(placement)}
      </span>
    );
  }
  if (!choosable) return null;
  const waiting = need !== null && need.kind !== "choose";
  const Icon = waiting
    ? ClockIcon
    : placement.state === "any"
      ? ServerCogIcon
      : placement.state === "will" || inCloud
        ? ServerIcon
        : LaptopIcon;
  const chip = runOnChipText(placement, menu.handingTo, inCloud, waiting);
  return (
    <>
      <Menu onOpenChange={menu.onOpenChange}>
        <MenuTrigger
          {...menu.triggerProps}
          render={
            <button
              type="button"
              aria-label="Where it runs"
              disabled={menu.pending}
              title={withFolder(
                placementTitle(placement) ??
                  (inCloud
                    ? "Runs nowhere yet. Choose the machine it should run on."
                    : "Runs on this machine. Choose a connected machine to hand it over."),
                placement,
                folder,
              )}
              className="inline-flex h-6 min-w-0 cursor-pointer items-center gap-1 rounded-md border border-dashed border-border px-1.5 text-xs text-foreground/80 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:hover:bg-transparent data-popup-open:bg-accent [&_svg]:size-3.5 [&_svg]:shrink-0"
            />
          }
        >
          {menu.pending ? <Spinner size="xs" /> : <Icon className="text-muted-foreground" />}
          <span className="max-w-44 min-w-0 truncate">
            <span className="max-sm:hidden">{chip.full}</span>
            <span className="sm:hidden">{chip.short}</span>
          </span>
          <ChevronDownIcon aria-hidden className="opacity-60" />
        </MenuTrigger>
        <MenuPopup align="start" className="max-w-80 min-w-64">
          <RunOnItems options={menu.options} value={menu.value} onPick={menu.onPick} />
          {inCloud ? <MachineLimitItems /> : null}
        </MenuPopup>
      </Menu>
      {menu.dialog}
    </>
  );
}

/** "On engine": the machine holding the task, and the way to take it back. */
function HeldChip({
  task,
  placement,
  folder,
}: {
  task: RunOnTask;
  placement: Extract<Placement, { state: "held" }>;
  folder: string | null;
}) {
  const inCloud = useInCloud();
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState<"pull" | "force" | { reassignTo: string; name: string } | null>(null);
  const { machines, project } = useRunOn(task);
  // Read once the popover opens, as the machine menu does.
  const { checkoutOf, loading } = useProjectCheckouts(
    task.projectId,
    machines.filter((m) => machineUsable(m) && m.id !== placement.machineId).map((m) => m.id),
    open,
  );
  const others = reassignOptions({ ...task, hold: task.hold ?? null }, project, machines, checkoutOf, loading);
  const run = useTaskActiveRun(task.id);
  const pullBack = usePullBack(task.id);
  const reassign = useReassign(task.id, { errorTitle: `${taskLabel(task)} wasn't reassigned` });
  const cancelIntent = useCancelHeldIntent(task.id);
  const tone = placement.offline
    ? "text-muted-foreground"
    : placement.waiting + placement.intents.length > 0
      ? "border-transparent bg-warning/8 text-warning-foreground dark:bg-warning/16"
      : "text-foreground/80";
  const label = taskLabel(task);
  const onSuccess = () => {
    setOpen(false);
    setConfirm(null);
  };
  const pending = pullBack.isPending || reassign.isPending;
  const go = () => {
    if (confirm === null) return;
    if (typeof confirm === "object") reassign.mutate(confirm.reassignTo, { onSuccess });
    else pullBack.mutate(confirm === "force", { onSuccess });
  };
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setConfirm(null);
      }}
    >
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={`Where it runs: ${heldLabel(placement)}`}
            title={withFolder(placementTitle(placement) ?? "", placement, folder) || undefined}
            className={cn(
              "inline-flex h-6 min-w-0 cursor-pointer items-center gap-1 rounded-md border border-border px-1.5 text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring data-popup-open:bg-accent [&_svg]:size-3.5 [&_svg]:shrink-0",
              tone,
            )}
          />
        }
      >
        {placement.offline ? <WifiOffIcon /> : <LockIcon className="opacity-70" />}
        <span className="min-w-0 truncate">{heldLabel(placement)}</span>
        <ChevronDownIcon aria-hidden className="opacity-60" />
      </PopoverTrigger>
      <PopoverPopup side="bottom" align="start" padding="compact" className="w-80 text-xs leading-relaxed">
        {confirm ? (
          <div className="space-y-2">
            {typeof confirm === "object" ? (
              <>
                <p className="font-medium text-foreground">
                  Reassign {label} to {confirm.name}?
                </p>
                <p className="text-muted-foreground">{reassignText(placement, confirm.name)}</p>
              </>
            ) : confirm === "pull" ? (
              <>
                <p className="font-medium text-foreground">
                  Pull {label} back{inCloud ? "" : " to this machine"}?
                </p>
                <p className="text-muted-foreground">
                  {placement.machineName} gives the task back with everything it did
                  {inCloud
                    ? ". Nothing works on it from then on, until you choose a machine again."
                    : ", and this machine fetches its branch. Runs, reviews and sessions happen here from then on."}
                </p>
              </>
            ) : (
              <>
                <p className="font-medium text-foreground">
                  Take {label} back without {placement.machineName}?
                </p>
                <p className="text-muted-foreground">
                  What {placement.machineName}&apos;s agent did since it was last reached isn&apos;t applied here. Once{" "}
                  {placement.machineName} is back, its agent is stopped, its work goes to the branch it was on, and what
                  it did meanwhile goes in the Logbook.
                </p>
              </>
            )}
            <div className="flex justify-end gap-1.5">
              <Button variant="ghost" size="xs" onClick={() => setConfirm(null)}>
                Cancel
              </Button>
              <Button
                variant={confirm === "force" ? "destructive" : "default"}
                size="xs"
                disabled={pending}
                onClick={go}
              >
                {pending ? <Spinner size="xs" /> : null}
                {typeof confirm === "object" ? "Reassign" : confirm === "force" ? "Take back" : "Pull back"}
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-2">
            <p className="text-muted-foreground">{heldSinceText(task, placement)}</p>
            <div className="flex items-start gap-2 rounded-md bg-accent/50 px-2 py-1.5">
              <ServerIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              <div className="min-w-0">
                <p className="font-medium text-foreground">{placement.machineName}</p>
                <p className="text-muted-foreground">
                  {[
                    placement.offline ? capitalize(sinceText(placement.machine?.lastSeenAt ?? null)) : "Connected",
                    placement.waiting > 0
                      ? `${placement.waiting} ${placement.waiting === 1 ? "change" : "changes"} made here waiting for it`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
              </div>
            </div>
            {placement.intents.length > 0 ? (
              <div className="space-y-1">
                <p className="font-medium text-foreground">Waiting for {placement.machineName} to give it back</p>
                {placement.intents.map((intent) => (
                  <div
                    key={intent.id}
                    className="flex items-center justify-between gap-2 rounded-md border border-border px-2 py-1"
                  >
                    <span className="min-w-0">
                      <span className="block text-foreground">{intentText(intent, task.id)}</span>
                      <span className="block text-muted-foreground">{askedText(intent.requestedAt)}</span>
                    </span>
                    <Button
                      variant="ghost"
                      size="xs"
                      disabled={cancelIntent.isPending}
                      onClick={() => cancelIntent.mutate(intent.id)}
                    >
                      Cancel
                    </Button>
                  </div>
                ))}
              </div>
            ) : null}
            <PullBackAction
              disabledReason={
                run
                  ? run.status === "queued"
                    ? "Sail has a run queued for this task. Pull it back once that finishes."
                    : `Sail is running on ${placement.machineName} for this task. Pull it back once that finishes.`
                  : placement.offline
                    ? `${placement.machineName} has to be reached to give the task back with its last changes.`
                    : null
              }
              onClick={() => setConfirm("pull")}
            >
              {inCloud ? "Pull back…" : "Pull back to this machine…"}
            </PullBackAction>
            {/* Also while a run hangs there: it can, for up to its grace period, on a machine that can't be reached. */}
            {placement.offline ? (
              <PullBackAction danger disabledReason={null} onClick={() => setConfirm("force")}>
                Take back without {placement.machineName}…
              </PullBackAction>
            ) : null}
            {others.map((other) => (
              <PullBackAction
                key={other.machineId}
                icon={ArrowRightIcon}
                disabledReason={other.disabledReason}
                onClick={() => setConfirm({ reassignTo: other.machineId, name: other.name })}
              >
                Reassign to {other.name}…
              </PullBackAction>
            ))}
          </div>
        )}
      </PopoverPopup>
    </Popover>
  );
}

/** "Asked just now", "Asked 5m ago". */
const askedText = (at: string) => {
  const elapsed = formatElapsedDurationLabel(at);
  return elapsed === "just now" ? "Asked just now" : `Asked ${elapsed} ago`;
};

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

function PullBackAction({
  children,
  disabledReason,
  danger = false,
  icon: Icon = Undo2Icon,
  onClick,
}: {
  children: ReactNode;
  disabledReason: string | null;
  danger?: boolean;
  icon?: typeof Undo2Icon;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabledReason !== null}
      onClick={onClick}
      className="flex w-full cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:hover:bg-transparent"
    >
      <Icon
        className={cn("mt-0.5 size-4 shrink-0", danger ? "text-destructive-foreground" : "text-muted-foreground")}
      />
      <span className="min-w-0">
        <span
          className={cn(
            "block font-medium",
            disabledReason ? "text-muted-foreground" : danger ? "text-destructive-foreground" : "text-foreground",
          )}
        >
          {children}
        </span>
        {disabledReason ? <span className="block text-muted-foreground">{disabledReason}</span> : null}
      </span>
    </button>
  );
}

/** Whether RunOnStripControl shows anything for this task, so the strip knows to put a separator after it. */
export function useRunOnStripShown(task: RunOnTask | undefined): boolean {
  const machines = useFleet().data?.machines ?? NO_MACHINES;
  const project = useBoard().data?.projects.find((p) => p.id === task?.projectId);
  const inCloud = useInCloud();
  if (!task) return false;
  return stripShowsMachine(
    placementOf(task, project, machines, inCloud),
    canChooseRunOn(task, project, machines, inCloud),
  );
}

/**
 * The machine chip in the hand-off window's strip, before the folder and branch. Outlined, since unlike them it saves
 * the choice onto the task, as the panel's chip does; tinted while the line under the strip warns or errs. Once a
 * machine holds the task it can't be changed, so it just names the machine.
 */
export function RunOnStripControl({ task, tone }: { task: RunOnTask; tone?: "warning" | "error" | undefined }) {
  const { machines, project, placement, choosable } = useRunOn(task);
  const menu = useTaskRunOnMenu(task, project, machines, choosable, false);
  const inCloud = useInCloud();
  // On Any machine, the machine a session started now would go to: the launch picks again as it starts.
  const preview = useMachinePickPreview(task.id, inCloud && placement.state === "any").data;
  const chip = cn(
    "border-border bg-background/60 text-foreground/85",
    tone === "warning" && "border-warning/45 text-warning-foreground hover:text-warning-foreground",
    tone === "error" && "border-destructive/45 text-destructive-foreground hover:text-destructive-foreground",
  );
  if (placement.state === "held") {
    return (
      <span
        title={placementTitle(placement) ?? undefined}
        className={cn(
          "inline-flex h-6 min-w-0 shrink-0 items-center gap-1 rounded-(--control-radius) border px-1.75 text-xs [&_svg]:size-3.5 [&_svg]:shrink-0",
          chip,
        )}
      >
        <ServerIcon aria-hidden />
        <span className="truncate">{placement.machineName}</span>
      </span>
    );
  }
  if (!stripShowsMachine(placement, choosable)) return null;
  const Icon =
    placement.state === "any" ? ServerCogIcon : placement.state === "will" || inCloud ? ServerIcon : LaptopIcon;
  return (
    <>
      <Menu onOpenChange={menu.onOpenChange}>
        <MenuTrigger
          {...menu.triggerProps}
          render={
            <ComposerControl
              size="xs"
              aria-label="Where it runs"
              className={chip}
              title={
                (placement.state === "any" ? anyPreviewText(preview).title : null) ??
                placementTitle(placement) ??
                undefined
              }
            />
          }
        >
          {menu.pending ? <Spinner size="xs" /> : <Icon />}
          {placement.state === "will"
            ? placement.machine.name
            : placement.state === "any"
              ? anyPreviewText(preview).label
              : inCloud
                ? "Choose a machine"
                : "This machine"}
          <ChevronDownIcon aria-hidden className="-me-1 size-3.5 opacity-60" />
        </MenuTrigger>
        <MenuPopup align="start" className="max-w-80 min-w-64">
          <RunOnItems label={runOnMenuLabel(task)} options={menu.options} value={menu.value} onPick={menu.onPick} />
          {inCloud ? <MachineLimitItems /> : null}
        </MenuPopup>
      </Menu>
      {menu.dialog}
    </>
  );
}

/**
 * An epic's chip in its panel on a cloud board: where its tasks run, a machine or Any machine, which each follows
 * unless it has a machine of its own (fleet.md#any-machine). Not set, they follow the project's default.
 */
export function EpicRunOnChip({ task }: { task: RunOnTask }) {
  const inCloud = useInCloud();
  const { machines, project } = useRunOn(task);
  const waitOf = useMachineWaits(task.projectId);
  const setRunOn = useSetRunOn(task.id, { handOver: false, errorTitle: `${taskLabel(task)}'s machine wasn't changed` });
  if (!inCloud || task.archivedAt || machines.length === 0) return null;
  const options = runOnOptions(project, machines, undefined, undefined, true, waitOf, { epic: true });
  const value = task.runOn ?? null;
  const chip = epicRunOnChipText(value, project, machines);
  const Icon = value === ANY_MACHINE ? ServerCogIcon : value ? ServerIcon : SparklesIcon;
  return (
    <Menu>
      <MenuTrigger
        render={
          <button
            type="button"
            aria-label="Where its tasks run"
            disabled={setRunOn.isPending}
            title={chip.title}
            className="inline-flex h-6 min-w-0 cursor-pointer items-center gap-1 rounded-md border border-dashed border-border px-1.5 text-xs text-foreground/80 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:hover:bg-transparent data-popup-open:bg-accent [&_svg]:size-3.5 [&_svg]:shrink-0"
          />
        }
      >
        {setRunOn.isPending ? <Spinner size="xs" /> : <Icon className="text-muted-foreground" />}
        <span className="max-w-44 min-w-0 truncate">
          <span className="max-sm:hidden">{chip.full}</span>
          <span className="sm:hidden">{chip.short}</span>
        </span>
        <ChevronDownIcon aria-hidden className="opacity-60" />
      </MenuTrigger>
      <MenuPopup align="start" className="max-w-80 min-w-64">
        <RunOnItems
          label="Its tasks run on"
          options={options}
          value={value}
          onPick={(option) => setRunOn.mutate(option.value)}
        />
      </MenuPopup>
    </Menu>
  );
}

/**
 * The card's number, with the machine's letter in front when the task runs on one: dashed before it starts, an amber
 * dot while edits made here wait for the machine, greyed and struck through while the machine can't be reached. Once
 * the task is back from its machine the letter stays as history, in a softer violet with no fill.
 */
export function MachineNumber({ task, placement }: { task: RunOnTask; placement: Placement }) {
  const number = taskLabel(task);
  if (placement.state === "here" || placement.state === "any") {
    return <span className="shrink-0 font-mono tabular-nums text-muted-foreground/70">{number}</span>;
  }
  const { letter, rest } = machineNumberParts(task, placement);
  if (placement.state === "ran") {
    return (
      <span
        title={placementTitle(placement) ?? undefined}
        data-machine-number="ran"
        className="inline-flex shrink-0 items-center gap-0.5 font-mono text-xs tabular-nums text-muted-foreground/70"
      >
        <b className="font-bold text-violet-700/60 dark:text-violet-300/60">{letter}</b>
        {rest}
        <span className="sr-only">{placementTitle(placement)}</span>
      </span>
    );
  }
  const offline = placement.state === "held" && placement.offline;
  const waiting = placement.state === "held" && placement.waiting + placement.intents.length > 0 && !offline;
  return (
    <span
      title={placementTitle(placement) ?? undefined}
      data-machine-number={placement.state}
      className={cn(
        "relative inline-flex h-4.5 shrink-0 items-center gap-0.5 rounded-[5px] px-1 font-mono text-xs tabular-nums",
        placement.state === "will"
          ? "text-muted-foreground shadow-[inset_0_0_0_1px] shadow-violet-500/45"
          : offline
            ? "bg-muted text-muted-foreground"
            : cn(MACHINE_FILL, "text-foreground/80"),
      )}
    >
      <b className={cn("font-bold", offline ? "line-through" : MACHINE_INK)}>{letter}</b>
      {rest}
      {waiting ? (
        <span aria-hidden className="absolute -end-1 -top-1 size-1.5 rounded-full bg-warning ring-2 ring-card" />
      ) : null}
      <span className="sr-only">{placementTitle(placement)}</span>
    </span>
  );
}

/** In the task panel while the machine holding the task can't be reached: what that means, and Try now. */
export function MachineOfflineCallout({ placement, sail }: { placement: Placement; sail: boolean }) {
  const check = useCheckMachine();
  if (placement.state !== "held" || !placement.offline || !placement.machine) return null;
  const { machineName, machine } = placement;
  return (
    <div
      role="status"
      className="space-y-1.5 rounded-lg bg-muted/60 px-3 py-2 text-xs leading-relaxed text-foreground/85"
    >
      <p>
        <span className="font-medium text-foreground">
          {machineName} {sinceText(machine.lastSeenAt)}.
        </span>{" "}
        {placement.beforeGoAhead
          ? `It hasn't started the task: if it stays away five minutes, the board takes the task back and picks another machine. `
          : "Its agent carries on there. "}
        What you change here is shown now and lands on {machineName} when it&apos;s back.
        {placement.disconnected
          ? `${sail ? "" : " Sail is off for this task."} To go on without waiting, reassign it or take it back from the chip above.`
          : null}
      </p>
      <Button variant="outline" size="xs" disabled={check.isPending} onClick={() => check.mutate(machine.id)}>
        {check.isPending ? <Spinner size="xs" /> : null}
        Try now
      </Button>
    </div>
  );
}

/** The steps that edits made here, still waiting for the machine holding the task, change (TaskHold.waitingSteps). */
const WaitingStepsContext = createContext<{
  steps: ReadonlySet<string>;
  machineName: string;
} | null>(null);

export function WaitingStepsProvider({ task, children }: { task: Pick<TaskSummary, "hold">; children: ReactNode }) {
  const steps = task.hold?.waitingSteps;
  const machineName = task.hold?.machineName ?? "";
  const value = useMemo(
    () => (steps && steps.length > 0 ? { steps: new Set(steps), machineName } : null),
    [steps, machineName],
  );
  return <WaitingStepsContext.Provider value={value}>{children}</WaitingStepsContext.Provider>;
}

/** A clock beside a step whose change made here hasn't reached the machine yet. Nothing otherwise. */
export function StepWaitingMark({ stepId }: { stepId: string }) {
  const waiting = useContext(WaitingStepsContext);
  if (!waiting?.steps.has(stepId)) return null;
  const text = `Changed here, waiting for ${waiting.machineName}: shown already, applied once it can be reached`;
  return (
    <span title={text} className="flex shrink-0 text-warning-foreground">
      <ClockIcon aria-hidden className="size-3.5" />
      <span className="sr-only">{text}</span>
    </span>
  );
}

/** In place of a Logbook entry's age while the edit that wrote it waits for the machine. */
export function EventWaitingMark({ machineName }: { machineName: string }) {
  return (
    <span
      title={`Waiting for ${machineName}: shown already, applied once it can be reached`}
      className="flex shrink-0 items-center gap-1 text-2xs text-warning-foreground"
    >
      <ClockIcon aria-hidden className="size-3" />
      waiting for {machineName}
    </span>
  );
}

/**
 * The strip's pick of where a session that writes code runs on a started task (#234): where the task's code is until
 * the user picks another machine, which the task then moves to at launch. `moveTo` is what the launch sends: null while
 * the pick is where the code already is, or when the window doesn't offer a move (a session that doesn't write code).
 */
export function useMovePick(task: RunOnTask | undefined, writesCode: boolean) {
  const machines = useFleet().data?.machines ?? NO_MACHINES;
  const project = useBoard().data?.projects.find((p) => p.id === task?.projectId);
  const [picked, setPicked] = useState<string | null>(null);
  const inCloud = useInCloud();
  const offered = !!task && canMoveForSession(task, project, machines, writesCode, inCloud);
  const code = task ? codeValueOf(task) : RUN_HERE;
  const pick = offered ? (picked ?? code) : null;
  const moveTo = pick && pick !== code ? pick : null;
  const nameOf = (value: string) =>
    value === RUN_HERE
      ? "This machine"
      : (machines.find((m) => m.id === value)?.name ?? task?.hold?.machineName ?? "the machine");
  return {
    offered,
    pick,
    moveTo,
    setPick: setPicked,
    fromName: nameOf(code),
    toName: moveTo ? nameOf(moveTo) : null,
  };
}

export type MovePick = ReturnType<typeof useMovePick>;

/**
 * The hand-off strip's machine chip for a session that writes code on a started task (#234): a menu of where it runs,
 * reading "Engine → Devbox" while the pick moves the task. Tinted while the line under the strip warns or refuses.
 */
export function MoveStripControl({
  task,
  move,
  tone,
  checking,
}: {
  task: RunOnTask;
  move: MovePick;
  tone?: "warning" | "error" | undefined;
  checking: boolean;
}) {
  const { machines, project } = useRunOn(task);
  const [warm, setWarm] = useState(false);
  const { checkoutOf, loading } = useProjectCheckouts(
    task.projectId,
    machines.filter(machineUsable).map((m) => m.id),
    warm,
  );
  const options = moveOptions(task, taskLabel(task), project, machines, checkoutOf, loading, useInCloud());
  const chip = cn(
    "border-border bg-background/60 text-foreground/85",
    tone === "warning" && "border-warning/45 text-warning-foreground hover:text-warning-foreground",
    tone === "error" && "border-destructive/45 text-destructive-foreground hover:text-destructive-foreground",
  );
  const Icon = (move.pick ?? RUN_HERE) === RUN_HERE ? LaptopIcon : ServerIcon;
  const warmUp = () => setWarm(true);
  return (
    <Menu onOpenChange={(open) => open && warmUp()}>
      <MenuTrigger
        onPointerEnter={warmUp}
        onFocus={warmUp}
        render={<ComposerControl size="xs" aria-label="Where this session runs" className={chip} />}
      >
        {checking ? <Spinner size="xs" /> : <Icon />}
        {move.toName ? (
          <span className="inline-flex items-center gap-1 whitespace-nowrap">
            {move.fromName}
            <ArrowRightIcon aria-label="moves to" className="size-3 opacity-70" />
            {move.toName}
          </span>
        ) : (
          move.fromName
        )}
        <ChevronDownIcon aria-hidden className="-me-1 size-3.5 opacity-60" />
      </MenuTrigger>
      <MenuPopup align="start" className="max-w-80 min-w-64">
        <RunOnItems
          label="This session runs on"
          options={options}
          value={move.pick}
          onPick={(option) => option.value && move.setPick(option.value)}
        />
      </MenuPopup>
    </Menu>
  );
}
