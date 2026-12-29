import {
  boardAtAddress,
  boardBasePath,
  type BoardList,
  type BoardRef,
  splitPagePath,
  storageKey,
  withBoardNote,
} from "@repo/contracts";
import { desktopBridge } from "./desktopBridge";

// Which of the server's boards this page is (docs/features/boards.md#addresses). The address says it by the board's name,
// so two tabs can be on two boards; going to another board loads the page anew, while a rename only changes the name in the
// address. Everything else goes by the board's id, which a rename doesn't change.

/** The board as the address has it: its name there, or its id in development; null at an address without a board. */
const named = splitPagePath(typeof location === "undefined" ? "/" : location.pathname).board;

/**
 * The page's board, once the server has said which: in the page, else in its list of boards (`pinBoard`). Empty for an address that is
 * no board's. A request from the page names it from then: at an address without a board the server answers for its default board, which
 * archiving this one changes, and the page would read and write another board's data before it is sent on.
 */
let pinned: string | null = typeof document === "undefined" ? null : boardOfPage();

/** The board the server wrote in the page it served; null when it has no such board. */
function boardOfPage(): string | null {
  return document.querySelector<HTMLMetaElement>('meta[name="board"]')?.content || null;
}

/**
 * Whether the board's id stays in the address: a desktop app from before the addresses had names (ADR 0033) goes by it,
 * and would take any other for the default board.
 */
export const idStaysInAddress = ((): boolean => {
  const bridge = typeof window === "undefined" ? null : desktopBridge();
  return bridge !== null && !bridge.boardShown;
})();

let base: string = named ? boardBasePath(idStaysInAddress && pinned ? pinned : named) : "";
if (named && base !== boardBasePath(named)) {
  const { pathname, search, hash } = location;
  history.replaceState(history.state, "", `${base}${splitPagePath(pathname).path}${search}${hash}`);
}

/** In front of the pages of this board: `/b/<name>`, or nothing at an address without a board. */
export const boardBase = (): string => base;

/** Takes the board's new address after a rename, as the boards list has it (`/b/<name>/`); `stayOnBoard` puts it in the address bar. */
export function boardRenamed(path: string): void {
  base = path.replace(/\/$/, "");
}

/** For the router: a page at any name is this board's, as Back can lead to one from before a rename. */
export const withoutBoard = {
  input: ({ url }: { url: URL }): URL => {
    url.pathname = splitPagePath(url.pathname).path;
    return url;
  },
};

/** Where a page of this board's is: `path` starts with a slash. */
export const onBoard = (path: string): string => `${base}${path}`;

/** Takes the board the server's list says this page is on; the first answer stands. Returns the page's board, empty for none. */
export function pinBoard({ boards, current }: Pick<BoardList, "boards" | "current">): string {
  if (pinned !== null) return pinned;
  pinned = named ? (boardAtAddress(boards, named)?.id ?? "") : current;
  if (named && pinned) {
    tellDesktopBoard();
    for (const run of whenFound) run();
  }
  return pinned;
}

const whenFound = new Set<() => void>();

/**
 * Runs `run` once the page learns which board its address names, when the page was served without it, as Vite does while the
 * server is away. What went by the board's id until then starts again. Returns a function that stops waiting.
 */
export function onBoardFound(run: () => void): () => void {
  whenFound.add(run);
  return () => void whenFound.delete(run);
}

/** Whether the address is a board's by now that was none's when the page was opened: only a load puts the page on it. */
export const boardCame = ({ boards }: Pick<BoardList, "boards">): boolean =>
  pinned === "" && named !== null && boardAtAddress(boards, named) !== null;

/** Whether requests know their board. */
export const boardKnown = (): boolean => pinned !== null;

/** Whether the page has a board: not before the server has said which, nor at an address that is no board's. */
export const hasBoard = (): boolean => !!pinned;

/** Whether `boardStorageKey` is the board's: at an address with a name, not until that is known to be a board's, and whose. */
export const boardRemembers = (): boolean => named === null || hasBoard();

/** Where a program path (`/api/…`, `/events`) of this board is: under the board's id once that is known. */
export const toBoard = (path: string): string => `${pinned ? boardBasePath(pinned) : base}${path}`;

/** In front of the paths a program outside this page calls, and of links that last: by the board's id. */
export const lastingBase = (): string => (named && pinned ? boardBasePath(pinned) : base);

/** This board's address, for prompts and links that are used outside this page. */
export const boardUrl = (): string => `${location.origin}${lastingBase()}`;

/** The path of the page that is open, as the router knows it: without the board. */
export const pagePath = (): string => splitPagePath(location.pathname).path;

/** Tells the desktop app which board the address names, before the page has anything else to say. */
export function tellDesktopBoard(): void {
  if (named && pinned) desktopBridge()?.boardShown?.({ board: pinned });
}

/**
 * The key of what this browser remembers about one board, such as folded columns or the last project: by its id, so a
 * rename loses nothing. What is about the user and not the board (the theme, panel widths) uses `storageKey`.
 */
export const boardStorageKey = (name: string): string => storageKey(named ? `${name}:${pinned || named}` : name);

let thisBoard: BoardRef | null = null;

/** Takes in the server's boards as they are now, for `forThisBoard`. */
export function tellBoardsApart({ boards, current }: BoardList): void {
  const found = boards.length > 1 ? boards.find(({ id }) => id === current) : undefined;
  thisBoard = found ? { id: found.id, name: found.name } : null;
}

/**
 * A prompt that leaves this page for an agent somewhere, with the board it is about when the server has several. One that a
 * launch sends goes without: the server adds it, as it knows whether the agent will reach more than this board.
 */
export const forThisBoard = (prompt: string): string => withBoardNote(prompt, thisBoard);
