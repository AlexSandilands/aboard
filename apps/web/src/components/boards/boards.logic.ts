// What the web app makes of the server's boards (docs/features/boards.md#the-web-app).
import { nextBoardColor, type BoardList, type BoardMove, type ListedBoard } from "@repo/contracts";
import { formatRelativeTimeLabel } from "~/lib/timestampFormat";
import { dayLabel } from "../settings/devices/devices.logic";

export interface PageBoard {
  /** The board this page was opened on; null for one the server hasn't got. */
  board: ListedBoard | null;
  /** Where the page has to go to stay on it: an archived first board leaves the address without a board to another. */
  moveTo: string | null;
}

/**
 * The board of an open page. `openedOn` is the board its address was when it was opened, and `base` what is in front of
 * its paths: an address without a board can be another board's by now.
 */
export function pageBoard(list: BoardList, openedOn: string, base: string): PageBoard {
  const board = list.boards.find(({ id }) => id === openedOn) ?? null;
  return { board, moveTo: board && board.path !== `${base}/` ? board.path : null };
}

/** Whether the page has nothing to show: its board is gone, or can't be read. */
export const isClosed = ({ board }: PageBoard): boolean => board === null || board.error !== null;

/** The boards the switcher offers, or null when there is nothing to switch to. The one that is open is always among them. */
export function switcherBoards(list: BoardList, openedOn: string): ListedBoard[] | null {
  const boards = list.boards.filter(({ id, state }) => state !== "archived" || id === openedOn);
  return boards.length > 1 ? boards : null;
}

/** What the browser's tab is called, so that tabs on two boards can be told apart. */
export const pageTitle = (app: string, list: BoardList, openedOn: string): string => {
  const name = list.boards.length > 1 ? list.boards.find(({ id }) => id === openedOn)?.name : undefined;
  return name ? `${name} · ${app}` : app;
};

export interface BoardGroups {
  active: ListedBoard[];
  archived: ListedBoard[];
}

export const boardGroups = ({ boards }: Pick<BoardList, "boards">): BoardGroups => ({
  active: boards.filter(({ state }) => state !== "archived"),
  archived: boards.filter(({ state }) => state === "archived"),
});

const taskCountLabel = (count: number): string =>
  count === 0 ? "No tasks" : `${count.toLocaleString()} task${count === 1 ? "" : "s"}`;

/** What is known of a board, each part a short phrase. What can't be read is left out. */
/** A board's row on the Boards page: its count of tasks, and where it went or when it was archived. */
export function boardFacts(board: Pick<ListedBoard, "taskCount" | "archivedAt" | "moved">, locale?: string): string[] {
  return [
    ...(board.taskCount === null ? [] : [taskCountLabel(board.taskCount)]),
    ...(board.moved
      ? [board.moved.state === "moving" ? `Moving to ${board.moved.to}` : `Moved to ${board.moved.to}`]
      : board.archivedAt
        ? [`Archived ${dayLabel(board.archivedAt, locale)}`]
        : []),
  ];
}

/** What is known of a board beyond its row, one click deeper: when it was made and last used. */
export function boardDates(board: Pick<ListedBoard, "createdAt" | "lastUsedAt">, locale?: string): string[] {
  return [
    `Created ${dayLabel(board.createdAt, locale)}`,
    board.lastUsedAt ? `Last used ${formatRelativeTimeLabel(board.lastUsedAt)}` : "Not used yet",
  ];
}

/** Where a moved board went: a link when it is an address, else the computer's name. */
export const movedHref = (to: string): string | null => (/^https?:\/\//i.test(to) ? to : null);

/** What the banner and the Boards page say of a board a move archived. */
export function movedLine(moved: BoardMove, locale?: string): string {
  return moved.state === "moving"
    ? `Being moved to ${moved.to}. It is read-only until the move ends, or until you turn it back on.`
    : `Moved to ${moved.to} on ${dayLabel(moved.at, locale)}. This copy is read-only: use the board there.`;
}

/** Asked before a moved board is turned back on: the two copies go their own ways from then. */
export function movedRestoreWarning(moved: BoardMove): string {
  return moved.state === "moving"
    ? `This board is being moved to ${moved.to}. Turned back on, the move stops, if it hasn't ended, and the board runs here. If it got there all the same, changes on either copy don't reach the other. Sail starts paused.`
    : `This board moved to ${moved.to}. Turned back on, it carries on from where it was when it moved, and changes on either copy don't reach the other. Sail starts paused.`;
}

/** Where its files are: on the server at `host`. */
export const boardPlace = (host: string): string => `Stored on ${host}, in`;

/** What can be done with a board, for whoever may manage them. */
export interface BoardActions {
  open: boolean;
  /** Not for the last one: a server without a board that runs is of no use. */
  archive: boolean;
  restore: boolean;
  /** One that couldn't be opened is tried again. */
  retry: boolean;
  delete: boolean;
}

export function boardActions(board: ListedBoard, { boards, current, canManage }: BoardList): BoardActions {
  const others = boards.some(({ id, state }) => id !== board.id && state !== "archived");
  const archived = board.state === "archived";
  // One that is leaving isn't deleted while the server's move may still need it.
  const moving = board.moved?.state === "moving";
  return {
    open: board.id !== current && board.error === null,
    archive: canManage && board.state === "open" && others,
    restore: canManage && archived,
    retry: canManage && board.state === "failed",
    delete: canManage && board.state !== "open" && others && !moving,
  };
}

/** What deleting a board takes along, asked before it is done. `bucket` is whether the server copies its boards to one. */
export function deleteText(
  { taskCount }: Pick<ListedBoard, "taskCount">,
  { bucket, elsewhere = false }: { bucket: boolean; elsewhere?: boolean },
): string {
  const tasks =
    taskCount === null
      ? "its tasks"
      : taskCount === 0
        ? "everything on it"
        : taskCount === 1
          ? "its one task"
          : `its ${taskCount.toLocaleString()} tasks`;
  const backups = bucket
    ? "The bucket keeps its copy for seven more days, and a GitHub backup stays where it is."
    : "A backup you made of it stays where it is.";
  // The server runs nothing itself, so it has no worktrees.
  const along = "the history, images and settings";
  // Machines are the server's (ADR 0038): they stay, for its other boards. Those of a board on another computer are that
  // server's to settle.
  const machines = elsewhere
    ? ""
    : " Its machines keep working for the other boards here, and remove what they kept of it.";
  return `This deletes ${tasks} for good, with ${along}.${machines} ${backups}`;
}

/** Why a name can't be used, as it is typed; null when it can, or is still empty. */
export function nameProblem(
  name: string,
  boards: readonly Pick<ListedBoard, "id" | "name">[],
  except?: string,
): string | null {
  const typed = name.trim().toLowerCase();
  const taken = boards.find((board) => board.id !== except && board.name.toLowerCase() === typed);
  return taken ? `There is a board named "${taken.name}" already.` : null;
}

export const newBoardColor = ({ boards }: { boards: readonly Pick<ListedBoard, "color">[] }): number =>
  nextBoardColor(boards.map(({ color }) => color));

/**
 * What a board's row shows after the user asks for `want` (null to close): one confirmation at a time, toggled by its
 * button. While its request runs it stays, so it can't be closed and opened again to send a second one.
 */
export function nextRowAction<T extends string>(doing: T | null, want: T | null, busy: boolean): T | null {
  if (busy) return doing;
  return want === doing ? null : want;
}
