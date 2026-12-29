import type { BoardEvent, BoardSnapshot, TaskStatus, TaskSummary } from "@repo/contracts";
import { replaceEqualDeep } from "@tanstack/react-query";
import { generateKeyBetween } from "fractional-indexing";

/** Applies a server BoardEvent to the cached board snapshot. Pure; returns the same object when nothing changed. */
export function applyBoardEvent(board: BoardSnapshot, event: BoardEvent): BoardSnapshot {
  switch (event.type) {
    case "project.upserted": {
      const exists = board.projects.some((p) => p.id === event.project.id);
      if (event.project.archivedAt) {
        // An archived lane leaves the board with its tasks; unarchiving republishes them.
        return {
          ...board,
          projects: board.projects.filter((p) => p.id !== event.project.id),
          tasks: board.tasks.filter((t) => t.projectId !== event.project.id),
        };
      }
      const projects = exists
        ? board.projects.map((p) => (p.id === event.project.id ? event.project : p))
        : [...board.projects, event.project];
      return { ...board, projects: sortByPosition(projects) };
    }
    case "project.deleted":
      return {
        ...board,
        projects: board.projects.filter((p) => p.id !== event.projectId),
        tasks: board.tasks.filter((t) => t.projectId !== event.projectId),
      };
    case "task.upserted": {
      const task = event.task;
      if (task.archivedAt) return { ...board, tasks: board.tasks.filter((t) => t.id !== task.id) };
      const exists = board.tasks.some((t) => t.id === task.id);
      return {
        ...board,
        // In its place: the others keep theirs, and with it their objects (see shareBoard).
        tasks: exists ? board.tasks.map((t) => (t.id === task.id ? task : t)) : [...board.tasks, task],
      };
    }
    case "task.deleted":
      return { ...board, tasks: board.tasks.filter((t) => t.id !== event.taskId) };
    case "integrations.changed":
      return { ...board, integrations: { ...board.integrations, t3: event.t3 } };
    case "labels.colors_changed":
      return { ...board, labelColors: event.labelColors };
    case "sail.changed":
      return { ...board, sail: event.sail };
    // Notifications and suggestions aren't part of the board snapshot; useBoardEvents refreshes their own caches.
    case "task.detail_changed":
    case "notification.created":
    case "notifications.changed":
    case "suggestions.changed":
    case "providers.changed":
    // Settings are a cache of their own; useBoardEvents reads them again.
    case "settings.changed":
    // The board's time zone is a setting; useBoardEvents patches it there.
    case "time_zone.changed":
    case "stats.changed":
    // The board's skills are Settings' own lists; useBoardEvents refetches them.
    case "skills.changed":
    // Connected machines are Settings' own list; useBoardEvents refetches it.
    case "fleet.changed":
    case "machineProviders.changed":
    // The server's list of boards, read apart from any board; useBoardEvents refetches it.
    case "boards.changed":
    // Who may do what is the session's and the devices page's; useBoardEvents refetches both.
    case "devices.changed":
    // A restore replaced the whole board; useBoardEvents refetches everything, the snapshot included.
    case "board.reset":
      return board;
  }
}

/** `next` with the objects of `previous` wherever an item says the same, matched by id rather than by place. */
function shareById<T extends { id: string }>(previous: T[], next: T[]): T[] {
  if (previous === next) return previous;
  const before = new Map(previous.map((item) => [item.id, item]));
  const shared = next.map((item): T => replaceEqualDeep(before.get(item.id), item));
  return shared.length === previous.length && shared.every((item, i) => item === previous[i]) ? previous : shared;
}

/**
 * `next` with the objects of `previous` wherever they say the same: a card is drawn again only when its task is another
 * object. TanStack's own comparison goes by place in a list, so one task that came or went would make a new object of
 * every task after it.
 */
export function shareBoard(previous: BoardSnapshot | undefined, next: BoardSnapshot): BoardSnapshot {
  if (!previous || previous === next) return next;
  const projects = shareById(previous.projects, next.projects);
  const tasks = shareById(previous.tasks, next.tasks);
  // The rest, with the lists taken as they were: that comparison goes by place.
  const shared = replaceEqualDeep(previous, { ...next, projects: previous.projects, tasks: previous.tasks });
  return shared.projects === projects && shared.tasks === tasks ? shared : { ...shared, projects, tasks };
}

const isBoard = (data: unknown): data is BoardSnapshot =>
  typeof data === "object" && data !== null && "tasks" in data && "projects" in data && "integrations" in data;

/** The board query's `structuralSharing`, which TanStack also calls with what each `select` made of the board. */
export function shareBoardData(previous: unknown, next: unknown): unknown {
  return isBoard(previous) && isBoard(next) ? shareBoard(previous, next) : replaceEqualDeep(previous, next);
}

/** Whether the event can change the board snapshot at all: the others are other caches' (see applyBoardEvent). */
export function eventChangesBoard(event: BoardEvent): boolean {
  switch (event.type) {
    case "project.upserted":
    case "project.deleted":
    case "task.upserted":
    case "task.deleted":
    case "integrations.changed":
    case "labels.colors_changed":
    case "sail.changed":
      return true;
    case "task.detail_changed":
    case "notification.created":
    case "notifications.changed":
    case "suggestions.changed":
    case "providers.changed":
    case "settings.changed":
    case "time_zone.changed":
    case "stats.changed":
    case "skills.changed":
    case "fleet.changed":
    case "machineProviders.changed":
    case "boards.changed":
    case "devices.changed":
    // useBoardEvents reads everything again for it.
    case "board.reset":
      return false;
  }
}

/**
 * Whether applying the event can move, add or remove cards or resize them, so the board should
 * remember where cards are first. A task edit that changes nothing a card shows doesn't.
 */
export function eventMovesCards(board: BoardSnapshot, event: BoardEvent): boolean {
  switch (event.type) {
    case "task.upserted": {
      const task = event.task;
      const before = board.tasks.find((t) => t.id === task.id);
      if (!before) return !task.archivedAt;
      return (
        !!task.archivedAt !== !!before.archivedAt ||
        task.status !== before.status ||
        task.position !== before.position ||
        task.projectId !== before.projectId ||
        task.parent?.id !== before.parent?.id ||
        task.priority !== before.priority ||
        task.title !== before.title ||
        task.labels.join("\n") !== before.labels.join("\n")
      );
    }
    case "task.deleted":
    case "project.upserted":
    case "project.deleted":
      return true;
    default:
      return false;
  }
}

function sortByPosition<T extends { position: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0));
}

/** Tasks for one lane cell (project × status), ordered by position. */
export function cellTasks(tasks: ReadonlyArray<TaskSummary>, projectId: string, status: TaskStatus): TaskSummary[] {
  return sortByPosition(tasks.filter((t) => t.projectId === projectId && t.status === status));
}

/**
 * Optimistically moves a task to `status` placed before `beforeId` / after `afterId`
 * (both within the destination cell). The server's task.upserted event replaces the result.
 */
export function optimisticMove(
  board: BoardSnapshot,
  taskId: string,
  to: { status: TaskStatus; beforeId?: string | null; afterId?: string | null },
  now = new Date().toISOString(),
): BoardSnapshot {
  const task = board.tasks.find((t) => t.id === taskId);
  if (!task) return board;
  const cell = cellTasks(board.tasks, task.projectId, to.status).filter((t) => t.id !== taskId);
  // Resolve the neighbours the same way the server's positionAmong does: before wins, else after, else append.
  const beforeIndex = to.beforeId ? cell.findIndex((t) => t.id === to.beforeId) : -1;
  const afterIndex = to.afterId ? cell.findIndex((t) => t.id === to.afterId) : -1;
  const [lo, hi] =
    beforeIndex >= 0
      ? [cell[beforeIndex - 1], cell[beforeIndex]]
      : afterIndex >= 0
        ? [cell[afterIndex], cell[afterIndex + 1]]
        : [cell.at(-1), undefined];
  let position: string;
  try {
    position = generateKeyBetween(lo?.position ?? null, hi?.position ?? null);
  } catch {
    position = task.position; // malformed keys: keep order until the server responds
  }
  return {
    ...board,
    tasks: board.tasks.map((t) => {
      if (t.id !== taskId) return t;
      // The server stamps every move as an update, so a column sorted by Recently updated puts the card where it
      // will stay rather than jumping once the server's event lands.
      if (to.status === t.status) return { ...t, position, updatedAt: now };
      // Leaving its column reopens a closed task; the server clears the resolution the same way.
      // statusChangedAt puts it on top of Done, which is newest-first.
      return {
        ...t,
        status: to.status,
        position,
        updatedAt: now,
        statusChangedAt: now,
        resolution: null,
        resolvedBy: null,
      };
    }),
  };
}

/** optimisticMove for a move request, which may leave the status unchanged. */
export const applyMove = (
  board: BoardSnapshot,
  {
    id,
    status,
    beforeId,
    afterId,
  }: { id: string; status?: TaskStatus; beforeId?: string | null; afterId?: string | null },
  now?: string,
) =>
  optimisticMove(
    board,
    id,
    { status: status ?? board.tasks.find((t) => t.id === id)?.status ?? "backlog", beforeId, afterId },
    now,
  );
