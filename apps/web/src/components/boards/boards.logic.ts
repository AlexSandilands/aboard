// What the web app makes of the server's boards (docs/features/boards.md#the-web-app).
import {
  boardBasePath,
  isLoopbackAddress,
  nextHue,
  type BoardList,
  type BoardMove,
  type ListedBoard,
} from "@repo/contracts";
import { formatRelativeTimeLabel } from "~/lib/timestampFormat";
import { dayLabel } from "../settings/devices/devices.logic";

export interface PageBoard {
  /** The board this page was opened on; null for one the server hasn't got. */
  board: ListedBoard | null;
  /** Where the page has to go to stay on it: a rename changes a board's address, and so does archiving the first one. */
  moveTo: string | null;
}

/**
 * The board of an open page. `openedOn` is the board its address was when it was opened, and `base` what is in front of
 * its paths: an address without a board can be another board's by now. `idStays` is `idStaysInAddress`.
 */
export function pageBoard(list: BoardList, openedOn: string, base: string, { idStays = false } = {}): PageBoard {
  const board = list.boards.find(({ id }) => id === openedOn) ?? null;
  if (!board) return { board, moveTo: null };
  const path = idStays && board.path !== "/" ? `${boardBasePath(board.id)}/` : board.path;
  return { board, moveTo: path === `${base}/` ? null : path };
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

/** A board's line on the Boards page: its tasks, then where it went, when it was archived, or when it was last used. */
export function boardFacts(
  board: Pick<ListedBoard, "taskCount" | "archivedAt" | "moved" | "lastUsedAt">,
  locale?: string,
): string[] {
  const when = board.moved
    ? `${board.moved.state === "moving" ? "Moving" : "Moved"} to ${board.moved.to}`
    : board.archivedAt
      ? `Archived ${dayLabel(board.archivedAt, locale)}`
      : board.lastUsedAt
        ? `Last used ${formatRelativeTimeLabel(board.lastUsedAt)}`
        : "Not used yet";
  return [...(board.taskCount === null ? [] : [taskCountLabel(board.taskCount)]), when];
}

/** Where a moved board went: a link when it is an address, else the computer's name. */
export const movedHref = (to: string): string | null => (/^https?:\/\//i.test(to) ? to : null);

/** What the banner and the Boards page say of a board a move archived. */
export function movedLine(moved: BoardMove, locale?: string): string {
  if (moved.state === "moving") {
    return `Being moved to ${moved.to}. It is read-only until the move ends, or you cancel it in Settings.`;
  }
  return isLoopbackAddress(moved.to)
    ? `Moved back to its own computer on ${dayLabel(moved.at, locale)}. This copy is read-only: use the board on that computer, at ${moved.to}, which works only there.`
    : `Moved to ${moved.to} on ${dayLabel(moved.at, locale)}. This copy is read-only: use the board there.`;
}

/** Asked before a moved board is turned back on: the two copies go their own ways from then. */
export const movedRestoreWarning = (moved: BoardMove): string =>
  `This board moved to ${moved.to}. Turned back on, it carries on from where it was when it moved, and changes on either copy don't reach the other. Sail pauses on every board.`;

/** What can be done with a board, for whoever may manage them. */
export interface BoardActions {
  open: boolean;
  /** Its name and colour. An archived one is read-only. */
  edit: boolean;
  /** As a file, which one that can't be read has nothing to put in. */
  download: boolean;
  /** Not for the last one: a server without a board that runs is of no use. */
  archive: boolean;
  /** It is that last one, so its menu says why it can't be archived. */
  lastOpen: boolean;
  restore: boolean;
  /** One that couldn't be opened is tried again. */
  retry: boolean;
  delete: boolean;
}

export function boardActions(board: ListedBoard, { boards, current, canManage }: BoardList): BoardActions {
  const others = boards.filter(({ id }) => id !== board.id);
  // One that couldn't be opened doesn't run, so it isn't what lets the last one go, though it is enough for a delete.
  const othersRun = others.some(({ state }) => state === "open");
  const archived = board.state === "archived";
  // One that is leaving isn't deleted or turned on while the server's move may still need it.
  const moving = board.moved?.state === "moving";
  return {
    open: board.id !== current && board.error === null,
    edit: canManage && !archived,
    download: canManage && board.error === null,
    archive: canManage && board.state === "open" && othersRun,
    lastOpen: canManage && board.state === "open" && !othersRun,
    // Not while the server moves away, which refuses it: cancelling or rolling back the move turns it on.
    restore: canManage && archived && !moving,
    retry: canManage && board.state === "failed",
    delete: canManage && board.state !== "open" && others.some(({ state }) => state !== "archived") && !moving,
  };
}

/** The one thing a board's row has a button for; the rest is in its menu, opening an archived board to read it too. */
export const mainAction = (can: BoardActions): "retry" | "restore" | "open" | null =>
  can.retry ? "retry" : can.restore ? "restore" : can.open ? "open" : null;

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
  nextHue(boards.map(({ color }) => color));
