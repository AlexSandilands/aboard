import {
  BRAND,
  SIGN_IN_PAGE_PATH,
  SIGN_OUT_PATH,
  BoardList,
  Health,
  boardBasePath,
  splitBoardPath,
  type DesktopBoardChoice,
  type DesktopBoardGroup,
  type DesktopListedBoard,
  type DesktopServer,
} from "@repo/contracts";

// Which board the window shows, of the two servers the app knows (docs/features/desktop.md#boards-on-a-cortex). Pure, so
// it is tested without Electron; main.ts does the asking and the loading.

/**
 * The two servers' origins: this computer's as the window loads it (Vite's in dev), null once the first run chose a
 * Cortex and there is no board on this computer; and Cortex's, if one was given.
 */
export interface BoardOrigins {
  local: string | null;
  cortex: string | null;
}

const originOf = (url: string | null): string | null => {
  if (url === null) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};

/** The page that opens a board: a server's start page for its default board, else `/b/<id>/`, which the server sends to `/` for its first. */
export function boardPageUrl(origin: string, board: string | null): string {
  return board ? `${origin}${boardBasePath(board)}/` : `${origin}/`;
}

/** The origin of the server that holds the board, or null for Cortex while there is no address. */
export function originFor(server: DesktopServer, origins: BoardOrigins): string | null {
  return server === "local" ? originOf(origins.local) : origins.cortex;
}

/**
 * Which board a page of the window is, by its address: a page of one of the two servers, `/b/<id>/…` or its default
 * board. Null for anything else, the app's own pages included.
 */
export function choiceOfUrl(url: string, origins: BoardOrigins): DesktopBoardChoice | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const local = originOf(origins.local);
  const server: DesktopServer | null =
    local !== null && parsed.origin === local ? "local" : parsed.origin === origins.cortex ? "cortex" : null;
  if (!server) return null;
  return { server, board: splitBoardPath(parsed.pathname).board };
}

export const sameChoice = (a: DesktopBoardChoice, b: DesktopBoardChoice): boolean =>
  a.server === b.server && a.board === b.board;

/** What a server's `/api/health` says it is, for an address given as a Cortex. */
export type HealthVerdict = "cortex" | "board" | "runner" | "other";

export function healthVerdict(body: unknown): HealthVerdict {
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
      return `That is a ${BRAND.name} board on a computer, not a Cortex.`;
    case "runner":
      return `That is a machine that runs tasks for a board, not a Cortex.`;
    case "other":
      return `Something answers there, but it isn't a ${BRAND.name} Cortex.`;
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
 * The board to open for a choice, given what its server listed: the one chosen while the server still has it, else
 * the server's default. A board that was archived while shown stays, as the board's own page does; only one that is
 * gone falls back. A group that couldn't be read keeps the choice: there is nothing to say it is gone.
 */
export function resolveChoice(choice: DesktopBoardChoice, group: DesktopBoardGroup | undefined): DesktopBoardChoice {
  if (!choice.board || !group || group.status !== "ok") return choice;
  const board = group.boards.find(({ id }) => id === choice.board);
  if (!board) return { server: choice.server, board: null };
  // The default board is opened at `/`, so it is remembered as the server's default, which it is either way.
  return board.isDefault ? { server: choice.server, board: null } : choice;
}

/** Whether `board` is the one on screen: a null choice is the server's default board. */
export function isShown(shown: DesktopBoardChoice, server: DesktopServer, board: DesktopListedBoard): boolean {
  return shown.server === server && (shown.board === board.id || (shown.board === null && board.isDefault));
}

/** The name of the board on screen as the list has it, for the tray's tooltip and the native dialogs. */
export function shownName(shown: DesktopBoardChoice, groups: readonly DesktopBoardGroup[]): string | null {
  const group = groups.find(({ server }) => server === shown.server);
  return group?.boards.find((board) => isShown(shown, shown.server, board))?.name ?? null;
}

/** A group's one line when it lists no boards: what the tray and Settings say in its place. */
export function groupNote(group: DesktopBoardGroup): string | null {
  switch (group.status) {
    case "ok":
      return group.boards.length ? null : "No boards";
    case "loading":
      return "Looking…";
    case "not-set":
      return "Not connected";
    case "signed-out":
      return "Not signed in";
    case "unreachable":
      return "Can't be reached";
    case "stopped":
      return "Server not running";
  }
}

/** What the two servers are called in the list. */
export const SERVER_LABELS: Record<DesktopServer, string> = { local: "This computer", cortex: "Cortex" };

/** Who sent a message over the bridge: the frame's address, and whether it is the window's top frame. */
export interface IpcSender {
  url: string | null;
  topFrame: boolean;
}

/**
 * Whether a message over the bridge may be acted on: only from the top frame of the board on screen. A page of the other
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

/**
 * The MCP address the tray copies: that of the server whose board is on screen, as one `/mcp` serves all of a server's
 * boards. This computer's carries its token; Cortex's never does, as an agent there needs a credential of its own.
 */
export function mcpAddress(
  server: DesktopServer,
  { localApi, token, cortex }: { localApi: string | null; token: string | null; cortex: string | null },
): string | null {
  if (server === "cortex") return cortex ? `${cortex}/mcp` : null;
  if (!localApi) return null;
  return token ? `${localApi}/mcp?token=${encodeURIComponent(token)}` : `${localApi}/mcp`;
}
