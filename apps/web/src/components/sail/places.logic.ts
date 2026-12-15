import {
  ANY_MACHINE_IS_FOR_TASKS,
  CHOOSE_A_MACHINE,
  SAIL_ORCHESTRATE,
  SAIL_REVIEW_PRS,
  type CustomAutomation,
  type SailPlace,
} from "@repo/contracts";
import { clockOf, withZone, zonedFormat } from "~/lib/boardClock.logic";

// Where a cloud board's automations run, project by project (docs/features/cortex.md#work-without-a-task).

/** Follows the project's Runs on, as a select's value. */
export const PROJECTS_MACHINE = "project";

const NEXT_RUN = zonedFormat(undefined, { weekday: "long", hour: "2-digit", minute: "2-digit", hour12: false });

/** "Next run Monday 08:00 (Asia/Tokyo)": by the machine's clock, which its schedules go by. */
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
  const { machineName, wait, nextAt, timeZone, source } = place;
  if (wait?.reason === "no-repository") return { tone: "info", text: `${wait.detail}.` };
  if (!machineName) {
    const ask = wait?.detail === ANY_MACHINE_IS_FOR_TASKS ? `${ANY_MACHINE_IS_FOR_TASKS}, so` : `${CHOOSE_A_MACHINE}:`;
    return { tone: "warning", text: `${ask} ${withoutMachine(place.automation, custom)}.` };
  }
  if (wait) {
    // Letting go names the machine it waits for, which isn't this one.
    const text = wait.reason === "letting-go" ? wait.detail : `Waiting for ${machineName}: ${wait.detail}`;
    return { tone: "warning", text: `${text}.` };
  }
  const whose = source === "project" ? `${machineName}, the project's machine` : machineName;
  return { tone: "info", text: nextAt ? `${whose}. ${nextRunText(nextAt, timeZone, browserZone)}.` : `${whose}.` };
}

/** The places of an automation to list: the projects it is on in, in the board's order. */
export function placesOf(
  places: readonly SailPlace[],
  automation: string,
  projects: ReadonlyArray<{ id: string; title: string }>,
): Array<{ place: SailPlace; title: string }> {
  return projects.flatMap(({ id, title }) => {
    const place = places.find((p) => p.automation === automation && p.projectId === id);
    return place?.on ? [{ place, title }] : [];
  });
}

/** What the section says of itself; null for an automation whose work always has a task, which runs where the task is. */
export function placesInfo(automation: string, custom: Pick<CustomAutomation, "trigger"> | undefined): string | null {
  if (automation === SAIL_ORCHESTRATE) {
    return "Orchestrate looks over a project from its machine, unless you pick another here. The sessions it asks for run where each task is.";
  }
  if (automation === SAIL_REVIEW_PRS) {
    return "Other people's pull requests are reviewed by the project's machine, with its GitHub login. A task's own pull request is reviewed where the task is.";
  }
  if (!custom) return null;
  return custom.trigger.kind === "schedule"
    ? "It runs on the machine picked here, or on each project's own, by that machine's clock. A machine that is offline is waited for, and runs it once when it is back."
    : "It runs on the task's machine, or on the project's when the task has none.";
}
