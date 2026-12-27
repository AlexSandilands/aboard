import {
  ANY_MACHINE,
  CHOOSE_A_MACHINE,
  SAIL_ORCHESTRATE,
  SAIL_REVIEW_PRS,
  machineListOf,
  machineListText,
  type CustomAutomation,
  type SailPlace,
} from "@repo/contracts";
import { clockOf, withZone, zonedFormat } from "~/lib/boardClock.logic";

// Where the board's automations run, project by project (docs/features/cortex.md#work-without-a-task).

/** Follows the project's Runs on, as a select's value. */
export const PROJECTS_MACHINE = "project";

/** Opens the chooser of several machines, as a select's value: never saved. */
export const CHOOSE_SEVERAL = "several";

/**
 * What an automation's machine select offers, and which of it is chosen: the project's (`follow`), Any machine, a list as
 * it is, the chooser of one, and each machine. One that was removed counts as no choice; a list stays one.
 */
export function machineChoices(
  value: string | null,
  machines: ReadonlyArray<{ id: string; name: string }>,
  follow: string,
): { current: string; options: Array<{ value: string; label: string; title?: string }> } {
  const list = machineListOf(value);
  const known = value === ANY_MACHINE || list !== null || machines.some((m) => m.id === value);
  return {
    current: value && known ? value : PROJECTS_MACHINE,
    options: [
      { value: PROJECTS_MACHINE, label: follow },
      { value: ANY_MACHINE, label: "Any machine" },
      ...(value && list
        ? [{ value, label: machineListText(list, machines), title: machineListText(list, machines, { full: true }) }]
        : []),
      // With one machine there is nothing to choose among, but a list saved before can still be changed.
      ...(machines.length > 1 || list ? [{ value: CHOOSE_SEVERAL, label: "Several machines…" }] : []),
      ...machines.map((m) => ({ value: m.id, label: m.name })),
    ],
  };
}

const NEXT_RUN = zonedFormat(undefined, { weekday: "long", hour: "2-digit", minute: "2-digit", hour12: false });

/** "Next run Monday 08:00 (Asia/Tokyo)": by the board's clock, which its schedules go by (ADR 0044). */
export function nextRunText(nextAt: string, timeZone: string | null, browserZone?: string): string {
  const clock = clockOf(timeZone, browserZone);
  return withZone(`Next run ${NEXT_RUN(clock.timeZone).format(new Date(nextAt))}`, clock);
}

/** What a project with no machine goes without, until one is chosen: work that belongs to a task runs where that is. */
function withoutMachine(automation: string, custom: Pick<CustomAutomation, "trigger"> | undefined): string {
  if (automation === SAIL_REVIEW_PRS) return "other people's pull requests aren't reviewed until you do";
  return custom && custom.trigger.kind !== "schedule"
    ? "until you do, it runs only for a task that has one"
    : "nothing runs until you do";
}

/** The line under a project: which machine, why nothing runs there now, or when it runs next. */
export function placeLine(
  place: SailPlace,
  custom?: Pick<CustomAutomation, "trigger">,
  browserZone?: string,
): { tone: "info" | "warning"; text: string } {
  const { machineName, wait, nextAt, timeZone, source, any, list } = place;
  if (wait?.reason === "no-repository") return { tone: "info", text: `${wait.detail}.` };
  const next = nextAt ? ` ${nextRunText(nextAt, timeZone, browserZone)}.` : "";
  if (wait?.reason === "left-out") {
    return { tone: "warning", text: `${wait.detail}: nothing runs until you let it.` };
  }
  // Letting go names the machine it waits for, which isn't the one picked here.
  if (wait?.reason === "letting-go") return { tone: "warning", text: `${wait.detail}.` };
  if (any) {
    const among = list ?? "Any machine";
    const whose = source === "project" ? `${among}, the project's choice` : among;
    // Each run picks its own, so what one would pick now is only today's answer, and none free now isn't for good.
    if (wait) return { tone: "warning", text: `${whose}: none can take it now (${wait.detail}).${next}` };
    return { tone: "info", text: `${whose}: each run picks one${machineName ? `, now ${machineName}` : ""}.${next}` };
  }
  if (!machineName) {
    return { tone: "warning", text: `${CHOOSE_A_MACHINE}: ${withoutMachine(place.automation, custom)}.` };
  }
  if (wait) return { tone: "warning", text: `Waiting for ${machineName}: ${wait.detail}.` };
  const whose = source === "project" ? `${machineName}, the project's machine` : machineName;
  return { tone: "info", text: `${whose}.${next}` };
}

/** The places of an automation to list: the projects it is on in, in the board's order. */
export function placesOf(
  places: readonly SailPlace[],
  automation: string,
  projects: ReadonlyArray<{ id: string; title: string }>,
  /** Projects keyed by a folder on one machine: worked on there or not at all, so there is nothing to pick. */
  folderProjects: ReadonlySet<string> = new Set(),
): Array<{ place: SailPlace; title: string; pickable: boolean }> {
  return projects.flatMap(({ id, title }) => {
    const place = places.find((p) => p.automation === automation && p.projectId === id);
    // Nor where no machine can have the project. A list that leaves the folder's machine out has to be changeable.
    const reason = place?.wait?.reason;
    const pickable = reason === "left-out" || (!folderProjects.has(id) && reason !== "no-repository");
    return place?.on ? [{ place, title, pickable }] : [];
  });
}

/** What the section says of itself; null for an automation whose work always has a task, which runs where the task is. */
export function placesInfo(automation: string, custom: Pick<CustomAutomation, "trigger"> | undefined): string | null {
  if (automation === SAIL_ORCHESTRATE) {
    return "Orchestrate looks over a project from its machine, unless you pick another here; on Any machine, or on several, each look goes to one that has room. The sessions it asks for run where each task is.";
  }
  if (automation === SAIL_REVIEW_PRS) {
    return "The board finds other people's pull requests and posts the reviews with its own GitHub sign-in (Settings › Source control & issues › GitHub); the review itself runs on the project's machine, or on Any machine on whichever has room. A task's own pull request is reviewed where the task is.";
  }
  if (!custom) return null;
  return custom.trigger.kind === "schedule"
    ? "It runs on the machine picked here, or on each project's own, by the board's clock; on Any machine, or on several, each run goes to one that has room. A machine that is offline is waited for, and runs it once when it is back."
    : "It runs on the task's machine, or on the project's when the task has none; on Any machine, on whichever has room.";
}
