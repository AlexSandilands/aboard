import {
  BRAND,
  SIGN_IN_PAGE_PATH,
  SIGN_OUT_PATH,
  BoardList,
  Health,
  UpdatingHealth,
  boardBasePath,
  splitBoardPath,
  splitPagePath,
  type DesktopBoardChoice,
  type DesktopBoardList,
  type DesktopListedBoard,
} from "@repo/contracts";

// Which of Cortex's boards the window shows (docs/features/desktop.md#boards-on-a-cortex). Pure, so it is tested without
// Electron; main.ts does the asking and the loading.

/** The page that opens a board: a server's start page for its default board, else `/b/<id>/`, which the server sends to `/` for its first. */
export function boardPageUrl(origin: string, board: string | null): string {
  return board ? `${origin}${boardBasePath(board)}/` : `${origin}/`;
}

/** Whether an address is a page of Cortex's, as the window loads them from `cortex`. The app's own pages aren't. */
export const isCortexPage = (url: string, cortex: string | null): boolean =>
  cortex !== null && URL.canParse(url) && new URL(url).origin === cortex;

/** What the page on screen said its address names (`DesktopBridge.boardShown`): `named` as the address has it. */
export interface SaidBoard {
  named: string;
  board: string;
}

/** What a page at `url` that says it is `choice` is remembered as; null when its address names no board. */
export function saidBoard(url: string, { board }: DesktopBoardChoice): SaidBoard | null {
  const { board: named } = splitPagePath(URL.canParse(url) ? new URL(url).pathname : "/");
  return named && board ? { named, board } : null;
}

/**
 * Which board a page of Cortex's is, by its address: `/b/<name>/…`, or its default board. A name says nothing until the page
 * has `said` whose it is, which is null here. An address that has an id is that board's, as an older server's all are; a board's
 * name can look like one, until its page says.
 */
export function choiceOfUrl(url: string, said: SaidBoard | null): DesktopBoardChoice | null {
  const { pathname } = new URL(url);
  const { board: named } = splitPagePath(pathname);
  if (!named) return { board: null };
  if (named === said?.named) return { board: said.board };
  const { board } = splitBoardPath(pathname);
  return board ? { board } : null;
}

export const sameChoice = (a: DesktopBoardChoice, b: DesktopBoardChoice): boolean => a.board === b.board;

/** What a server's `/api/health` says it is, for an address given as a Cortex. */
export type HealthVerdict = "cortex" | "board" | "runner" | "updating" | "other";

export function healthVerdict(body: unknown): HealthVerdict {
  if (UpdatingHealth.safeParse(body).data?.id === BRAND.id) return "updating";
  const parsed = Health.safeParse(body);
  if (!parsed.success || parsed.data.id !== BRAND.id) return "other";
  return parsed.data.role === "cortex" ? "cortex" : parsed.data.role === "runner" ? "runner" : "board";
}

/** Why an address that answered isn't a Cortex, in a sentence; null when it is one. */
export function notACortex(verdict: HealthVerdict): string | null {
  switch (verdict) {
    case "cortex":
      return null;
    case "board":
      return `That is a ${BRAND.name} board on a computer, not a server to connect to.`;
    case "runner":
      return "That is a machine that runs tasks for a server, not the server.";
    case "updating":
      return "Cortex is being updated. Try again in a few minutes.";
    case "other":
      return `Something answers there, but it isn't a ${BRAND.name} server.`;
  }
}

/**
 * The boards of a server's `GET /api/boards` as the list shows them: the board's own switcher's, archived boards left
 * out but for the one on screen. Null for an answer that isn't a list of boards.
 */
export function listedBoards(body: unknown, shown: string | null): DesktopListedBoard[] | null {
  const parsed = BoardList.safeParse(body);
  if (!parsed.success) return null;
  return parsed.data.boards
    .filter(({ id, state }) => state !== "archived" || id === shown)
    .map(({ id, name, color, state, isDefault }) => ({ id, name, color, archived: state === "archived", isDefault }));
}

/**
 * The board to open for a choice, given what Cortex listed: the one chosen while Cortex still has it, else its
 * default. A board that was archived while shown stays, as the board's own page does; only one that is gone falls
 * back. A list that couldn't be read keeps the choice: there is nothing to say it is gone.
 */
export function resolveChoice(choice: DesktopBoardChoice, list: DesktopBoardList): DesktopBoardChoice {
  if (!choice.board || list.status !== "ok") return choice;
  const board = list.boards.find(({ id }) => id === choice.board);
  // The default board is opened at `/`, so it is remembered as Cortex's default, which it is either way.
  return !board || board.isDefault ? { board: null } : choice;
}

/** Whether `board` is the one on screen: a null choice is Cortex's default board. */
export function isShown(shown: DesktopBoardChoice, board: DesktopListedBoard): boolean {
  return shown.board === board.id || (shown.board === null && board.isDefault);
}

/** The name of the board on screen as the list has it, for the tray's tooltip and the native dialogs. */
export function shownName(shown: DesktopBoardChoice, list: DesktopBoardList): string | null {
  return list.boards.find((board) => isShown(shown, board))?.name ?? null;
}

/** The list's one line when it has no boards: what the tray and Settings say in their place. */
export function listNote(list: DesktopBoardList): string | null {
  switch (list.status) {
    case "ok":
      return list.boards.length ? null : "No boards";
    case "loading":
      return "Looking…";
    case "not-set":
      return "Not connected";
    case "signed-out":
      return "Not signed in";
    case "unreachable":
      return "Can't be reached";
  }
}

/** Who sent a message over the bridge: the frame's address, and whether it is the window's top frame. */
export interface IpcSender {
  url: string | null;
  topFrame: boolean;
}

/**
 * Whether a message over the bridge may be acted on: only from the top frame of the board on screen. A page of another
 * server, the app's own page, and a frame inside the board (agents' art) are refused, as is anything once another board
 * replaced the one that sent it.
 */
export function fromBoardOnScreen(sender: IpcSender, onScreen: { origin: string; appPage: boolean }): boolean {
  if (onScreen.appPage || !sender.topFrame || !sender.url) return false;
  try {
    return new URL(sender.url).origin === new URL(onScreen.origin).origin;
  } catch {
    return false;
  }
}

/**
 * Whether an address is a page of Cortex's sign-in, which the app replaces with its own: `signed-out` once the session
 * ended (the owner signed out there, or it was revoked or ran out while a board was open), else `sign-in`. Its sign-out
 * goes through, since that revokes the session.
 */
export function cortexAuthPage(
  url: string,
  cortex: string | null,
  boardWasOpen: boolean,
): "sign-in" | "signed-out" | null {
  if (!cortex || !URL.canParse(url)) return null;
  const { origin, pathname } = new URL(url);
  if (origin !== cortex || pathname === SIGN_OUT_PATH) return null;
  if (pathname !== SIGN_IN_PAGE_PATH && !pathname.startsWith(`${SIGN_IN_PAGE_PATH}/`)) return null;
  return pathname === `${SIGN_IN_PAGE_PATH}/signed-out` || boardWasOpen ? "signed-out" : "sign-in";
}
