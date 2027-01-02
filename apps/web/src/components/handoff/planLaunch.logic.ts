// One planning session for several tasks, started on a machine (docs/features/agent-handoff.md#plan-tasks-several-tasks-at-once): which
// machines can start it, which the window starts on, and what is said once it runs.
import {
  AGENT_HARNESSES,
  cliSessionAvailability,
  taskLabel,
  taskNumberList,
  type AgentHarness,
  type Machine,
  type MachineProjectT3,
  type Project,
  type TaskSummary,
} from "@repo/contracts";
import {
  machineOffline,
  machineUsable,
  placeOptions,
  runsOnMachines,
  type CheckoutOf,
  type RunOnOption,
} from "~/components/task/runOn.logic";
import type { PlanStart } from "~/state/ui";
import { heldT3Entry } from "./machineT3.logic";

/** What starts on a machine: a thread in its T3 Code, or a session of one of its CLIs. */
export type MachinePlanStart = Exclude<PlanStart, "copy">;

/** What the board knows of the project on each machine. */
export interface PlanMachineFacts {
  machines: readonly Machine[];
  checkoutOf: CheckoutOf;
  loading: (machineId: string) => boolean;
  /** The project in the machine's T3 Code, and whether that is still being read. */
  t3Of: (machineId: string) => MachineProjectT3 | undefined;
  t3Loading: (machineId: string) => boolean;
}

type PlanProject = Pick<Project, "title" | "workspaceRoot" | "runOn" | "repository" | "onMachine">;

/** The machines with where the project is on each; off where it isn't, or can't be reached. */
const placesOf = (project: PlanProject, { machines, checkoutOf, loading }: PlanMachineFacts): RunOnOption[] =>
  placeOptions(project, machines, checkoutOf, loading);

/** Each machine for the window's menu: one that can't start this kind of session now is off, with why. */
export function planMachineOptions(project: PlanProject, facts: PlanMachineFacts, start: MachinePlanStart) {
  return placesOf(project, facts).map((option): RunOnOption => {
    const machine = facts.machines.find((m) => m.id === option.value);
    if (option.disabled || !machine) return option;
    const off = (detail: string): RunOnOption => ({ ...option, detail, disabled: true, group: "waiting" });
    if (machine.plansSeveralTasks === false) return off("Needs an update");
    if (start !== "t3-code") {
      const cli = cliSessionAvailability(machine, start);
      return cli.state === "unavailable" ? off(cli.reason) : option;
    }
    if (facts.t3Loading(machine.id)) {
      return { ...option, detail: "Checking…", disabled: true, checking: true };
    }
    const held = { machineId: machine.id, machineName: machine.name };
    const t3 = heldT3Entry(held, machine, facts.t3Of(machine.id), project.title);
    return t3.reason ? off(t3.reason) : option;
  });
}

/** The machine the window starts on: the project's own choice when it can, else the first that can. Null while unknown. */
export function firstPlanMachine(options: readonly RunOnOption[], projectRunOn: string | null): string | null {
  if (options.some((o) => o.checking)) return null;
  const ready = options.filter((o) => !o.disabled);
  return (ready.find((o) => o.value === projectRunOn) ?? ready[0])?.value ?? null;
}

/**
 * Why no planning session can start anywhere, whatever it runs in, said once under the menu's entries; null when some
 * machine has the project, or may have.
 */
export function noPlanMachine(project: PlanProject, facts: PlanMachineFacts): string | null {
  // First: nothing says where such a project is, so no machine is known to lack it.
  if (!runsOnMachines(project)) {
    return facts.machines.some(machineUsable) ? "Give the project its repository first" : "Connect a machine first";
  }
  const places = placesOf(project, facts);
  if (places.some((o) => !o.disabled || o.checking)) return null;
  const home = project.onMachine && facts.machines.find((m) => m.id === project.onMachine?.machineId);
  if (home && machineOffline(home)) return `${home.name}, where its folder is, can't be reached`;
  return places.some((o) => o.group === "set-up")
    ? "Choose the project's folder on a machine first, under Settings › Projects"
    : "Connect a machine first";
}

/** Why this kind of session can start on no machine, or null when it can, or isn't known yet. */
export function planStartOff(project: PlanProject, facts: PlanMachineFacts, start: MachinePlanStart): string | null {
  const options = planMachineOptions(project, facts, start);
  if (options.some((o) => !o.disabled || o.checking)) return null;
  // Of those with the project there, the one with its folder, or that its tasks would run on, says it best.
  const home = project.onMachine?.machineId ?? project.runOn;
  const near = options.filter((o) => o.group === "waiting");
  const said = near.find((o) => o.value === home) ?? near[0];
  if (!said) return null;
  return said.detail.includes(said.label) ? said.detail : `${said.label}: ${said.detail}`;
}

type NumberedTask = Pick<TaskSummary, "number" | "numberPrefix">;

/** Which tasks a started session is linked to, and which it couldn't be (`unlinked`, as "#4"). */
export function planLinkedLine(
  tasks: readonly NumberedTask[],
  unlinked: readonly string[],
  /** The CLI that starts, null for a T3 Code thread. */
  harness: AgentHarness | null,
): string {
  const linked = tasks.filter((t) => !unlinked.includes(taskLabel(t)));
  const named = taskNumberList(linked);
  if (harness && !AGENT_HARNESSES[harness].presetSessionId) {
    return `It links itself to ${named} once ${AGENT_HARNESSES[harness].label} starts.`;
  }
  const missed = unlinked.length > 0 ? `It couldn't be linked to ${unlinked.join(", ")}.` : null;
  const made = linked.length > 0 ? `${named} ${linked.length === 1 ? "is" : "are"} linked to it.` : null;
  return [made, missed].filter(Boolean).join(" ");
}
