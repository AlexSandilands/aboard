import type { TaskDetail } from "@repo/contracts";
import { LEGACY_SECTION_ORDER } from "./sections.logic";

/**
 * More-menu actions that can be pinned beside the title, in menu order. Submenus (move, close as)
 * need a second pick and delete is destructive, so neither is a sensible one-click button.
 */
export const PINNABLE_ACTIONS = ["jump", "plan", "reopen", "archive", "copy-link"] as const;

export type PinnableAction = (typeof PINNABLE_ACTIONS)[number];

type TaskState = Pick<TaskDetail, "resolution" | "archivedAt" | "status" | "kind">;

/** Pins in menu order, with duplicates and unknown ids (e.g. from older storage) dropped. */
export function normalizePins(pins: ReadonlyArray<unknown>): PinnableAction[] {
  return PINNABLE_ACTIONS.filter((id) => pins.includes(id));
}

export function togglePin(pins: ReadonlyArray<unknown>, id: PinnableAction): PinnableAction[] {
  const current = normalizePins(pins);
  return current.includes(id) ? current.filter((pin) => pin !== id) : normalizePins([...current, id]);
}

/** Pins a browser starts with: the jump to the card, which is the one most people reach for. */
export const DEFAULT_PINS: PinnableAction[] = ["jump"];

/**
 * Upgrades the stored task panel prefs. Version 0 predates the jump action, so it gets it pinned like a new browser
 * does (it can be unpinned again). Versions before 2 had no say in the default section order, which then changed (#3):
 * a layout without a saved order keeps the old one, so only a first-time install gets the new default. Versions before 3
 * named the Sail and Logbook sections "autopilot" and "activity" (ADR 0024).
 */
export function migrateTaskPanelPrefs(persisted: unknown, version: number): Record<string, unknown> {
  const old = (typeof persisted === "object" && persisted !== null ? persisted : {}) as Record<string, unknown>;
  let next = old;
  if (version < 1) {
    const pins = Array.isArray(old.pinnedActions) ? old.pinnedActions : [];
    next = { ...next, pinnedActions: normalizePins([...pins, "jump"]) };
  }
  if (version < 2) {
    const sections = asRecord(old.sections);
    const hasOrder = Array.isArray(sections.order) && sections.order.length > 0;
    if (!hasOrder) next = { ...next, sections: { ...sections, order: [...LEGACY_SECTION_ORDER] } };
  }
  if (version < 3 && next.sections) next = { ...next, sections: renameSections(asRecord(next.sections)) };
  return next;
}

const asRecord = (value: unknown) =>
  (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;

const RENAMED_SECTIONS: Record<string, string> = { autopilot: "sail", activity: "logbook" };

/** A saved layout's section ids, in its lists (order, hidden) and as its keys (collapsed, columns). */
function renameSections(sections: Record<string, unknown>): Record<string, unknown> {
  const renamed = (id: unknown) => (typeof id === "string" ? (RENAMED_SECTIONS[id] ?? id) : id);
  return Object.fromEntries(
    Object.entries(sections).map(([name, value]) => [
      name,
      Array.isArray(value)
        ? value.map(renamed)
        : typeof value === "object" && value !== null
          ? Object.fromEntries(Object.entries(value).map(([id, choice]) => [renamed(id), choice]))
          : value,
    ]),
  );
}

/** Pinnable actions the More menu lists for this task. */
export function menuActions(task: TaskState): PinnableAction[] {
  // An epic has no plan. Like a task, only a closed one is reopened, and an epic once it is unarchived: its status
  // then follows its tasks again.
  const epic = task.kind === "epic";
  const reopen = task.resolution !== null && !(epic && task.archivedAt !== null);
  return PINNABLE_ACTIONS.filter((id) => (id !== "plan" || !epic) && (id !== "reopen" || reopen));
}

/** Pinned buttons to show beside the title, in menu order. */
export function pinnedButtons(pins: ReadonlyArray<unknown>, task: TaskState): PinnableAction[] {
  const menu = menuActions(task);
  // The top bar already offers Archive on finished tasks; a pinned copy would sit right below it.
  const topBarArchive = task.status === "done" && task.archivedAt === null && task.kind !== "epic";
  return normalizePins(pins).filter((id) => menu.includes(id) && !(id === "archive" && topBarArchive));
}
