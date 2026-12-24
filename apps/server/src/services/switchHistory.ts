import {
  isOnMode,
  type CustomAutomation,
  type CustomDefinition,
  type SailOnMode,
  type SailSetting,
} from "@repo/contracts";
import type { Repos } from "../db/repos/index.ts";

// Where a custom automation was last on, read from its switches (docs/features/cortex.md#automations-agents-write): what
// a yes to one that is off goes back to (automationRequests.ts), and what one brought in keeps (boards/takeShared.ts).

/** Where an automation was last on when not for every project: projects and epics of any board, by id, gone or not. */
export interface LastPlaces {
  /** On when it was really on in them, if only at first; Preview when it was never more. */
  mode: SailOnMode;
  /** None when it is nowhere to go back to here: it came from a server where every project had it. */
  places: string[];
}

/** Really on before counts over only previewed before: a new one starts in Preview, so it has been that somewhere. */
const ON_MODES: readonly SailOnMode[] = ["on", "preview"];

/** Both together, or the ones it was really on in when the others only had it in Preview. */
export function addPlaces(to: LastPlaces | undefined, more: LastPlaces): LastPlaces {
  if (to && to.mode !== more.mode) return to.mode === "on" ? to : more;
  return { mode: more.mode, places: [...new Set([...(to?.places ?? []), ...more.places])] };
}

export function switchHistory(repos: Pick<Repos, "projects" | "tasks">) {
  /** Whether the project is here and not archived: Sail runs nothing in one that is. */
  const isOpen = (projectId: string): boolean => repos.projects.get(projectId)?.archivedAt === null;

  /** The epics the automation's switches count for, by id: one archived, or any for a schedule, has no say. */
  const epicsFor = ({ trigger }: Pick<CustomDefinition, "trigger">, ids: readonly (string | null)[]) =>
    trigger.kind === "schedule"
      ? []
      : ids.flatMap((id) => {
          const epic = id === null ? undefined : repos.tasks.get(id);
          return epic?.kind === "epic" && epic.archivedAt === null && isOpen(epic.projectId) ? [epic] : [];
        });

  /** Whether the switch has a say: not one of an archived project or epic, nor an epic's for a schedule. */
  const counts = (custom: CustomAutomation, row: SailSetting): boolean =>
    row.scopeKind === "board" ||
    (row.scopeKind === "project" ? isOpen(row.scopeId!) : epicsFor(custom, [row.scopeId]).length > 0);

  /** When the switch went off or, for one still on, stopped counting as its project or epic was archived or deleted. */
  const wentOffAt = (custom: CustomAutomation, row: SailSetting): string => {
    // Not when the row last changed: an edit of its settings leaves the switch as it was.
    if (!isOnMode(row.mode)) return row.lastOnAt ?? row.updatedAt;
    // After any time.
    if (counts(custom, row)) return "~";
    const epic = row.scopeKind === "epic" ? repos.tasks.getAny(row.scopeId!) : null;
    const project = repos.projects.get(epic?.projectId ?? row.scopeId!);
    const ended = [epic?.archivedAt, epic?.deletedAt, project?.archivedAt].flatMap((at) => at ?? []).sort();
    // Nothing dates a trigger that became a schedule, which an epic's switch has no say in: it was on when written.
    return ended[0] ?? row.updatedAt;
  };

  /**
   * Of switches that have all been on, the ones it was last on by. A row remembers that for good, so one that went off
   * before or with the switch above it only says what came earlier: on in one project, then everywhere, then off was
   * last on everywhere. One that went off after the switch above it was on by itself since.
   */
  const lastOnBy = (custom: CustomAutomation, rows: readonly SailSetting[]): SailSetting[] => {
    const wentOff = new Map(rows.map((row) => [row, wentOffAt(custom, row)] as const));
    const isLater = (row: SailSetting, than: SailSetting): boolean => wentOff.get(row)! > wentOff.get(than)!;
    const isAbove = (above: SailSetting, row: SailSetting): boolean =>
      above.scopeKind === "board"
        ? row.scopeKind !== "board"
        : above.scopeKind === "project" &&
          row.scopeKind === "epic" &&
          // In the trash too: its project's older switch says no more for that.
          repos.tasks.getAny(row.scopeId ?? "")?.projectId === above.scopeId;
    return rows.filter((row) =>
      rows.every(
        (other) => !(isAbove(other, row) && !isLater(row, other)) && !(isAbove(row, other) && isLater(other, row)),
      ),
    );
  };

  /** The switches it was last on by, and the mode; null when none was ever on. */
  const lastOn = (
    custom: CustomAutomation,
    rows: readonly SailSetting[],
  ): { mode: SailOnMode; by: SailSetting[] } | null =>
    ON_MODES.map((mode) => ({
      mode,
      by: lastOnBy(
        custom,
        rows.filter((s) => s.lastOnMode === mode),
      ),
    })).find(({ by }) => by.length > 0) ?? null;

  /** Whether `id` is the project of the switch's epic, or an epic in the switch's project. */
  const isAround = (id: string, { scopeKind, scopeId }: SailSetting): boolean =>
    scopeKind === "epic"
      ? repos.tasks.getAny(scopeId!)?.projectId === id
      : repos.tasks.getAny(id)?.projectId === scopeId;

  return { isOpen, epicsFor, counts, lastOn, isAround };
}
