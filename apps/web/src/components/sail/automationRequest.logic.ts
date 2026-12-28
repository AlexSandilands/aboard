import {
  boardsNamed,
  CHOOSE_A_MACHINE,
  folderLeftOut,
  NO_REPOSITORY,
  requestProjectTitle,
  type AutomationApproval,
  type AutomationRequest,
} from "@repo/contracts";

// What an agent asks for on the board's automations, as its page shows it
// (docs/features/cortex.md#automations-agents-write).

/** Where a yes has it run: a sentence, the projects with their machines, and what to know besides. */
export function requestPlaces(request: AutomationRequest): {
  heading: string;
  rows: Array<{ id: string; title: string; where: string; tone: "info" | "warning" }>;
  note: string | null;
} {
  const { everywhere, projects, boards, next, live, kind } = request;
  const placeOf = ({ machineName, noRepository, leftOut }: AutomationRequest["projects"][number]) => {
    if (noRepository) return { where: NO_REPOSITORY, tone: "info" as const };
    if (!machineName) return { where: CHOOSE_A_MACHINE, tone: "warning" as const };
    if (leftOut) return { where: folderLeftOut(machineName), tone: "warning" as const };
    return { where: `on ${machineName}`, tone: "info" as const };
  };
  const rows = projects.map((project) => ({
    id: project.id,
    title: requestProjectTitle(project),
    ...placeOf(project),
  }));
  const off = kind === "change" && !live;
  // Not even in another board's: it is off, or what it was asked for is gone, which the refusal says.
  const nowhere = rows.length === 0 && boards.length === 0 && !everywhere;
  const heading = off
    ? "It is off, and stays off."
    : // On in projects of other boards alone, which the note names.
      nowhere || (rows.length === 0 && boards.length > 0)
      ? "In no project of this board."
      : everywhere
        ? "In every project, ones you add later too:"
        : rows.length === 1
          ? "In one project:"
          : `In ${rows.length} projects:`;
  const notes = [
    boards.length > 0 ? `It runs in projects of ${boardsNamed(boards)}${rows.length > 0 ? " too" : ""}.` : null,
    next.trigger.kind === "schedule" || off || nowhere
      ? null
      : "A task that is set to a machine has it run there instead.",
    !off && rows.some((r) => r.where === CHOOSE_A_MACHINE) ? "Without a machine it waits until you choose one." : null,
    !off && projects.some((p) => p.leftOut)
      ? "Where the folder's machine is left out, nothing runs until you let it run on that machine."
      : null,
  ].filter((n) => n !== null);
  return { heading, rows, note: notes.length > 0 ? notes.join(" ") : null };
}

/** "Switched on after your spoken yes, through Claude", for a recorded yes; `when` follows it. */
export function approvalLine(approval: AutomationApproval): string {
  const what = approval.change ? "Last change applied" : "Switched on";
  return approval.how === "spoken"
    ? `${what} after your spoken yes, through ${approval.by.name ?? "your connector"}`
    : `${what} by you, on this page`;
}
