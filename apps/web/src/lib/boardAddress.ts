import {
  boardBasePath,
  type BoardList,
  type BoardRef,
  splitBoardPath,
  storageKey,
  withBoardNote,
} from "@repo/contracts";

// Which of the server's boards this page is (docs/features/boards.md). The address says it, so two tabs can be on two
// boards; it can't change while the page is open, as going to another board loads the page anew.

const { board } = splitBoardPath(typeof location === "undefined" ? "/" : location.pathname);

/** In front of everything this board serves: `/b/<id>`, or nothing at an address without a board. */
export const boardBase: string = board ? boardBasePath(board) : "";

/** Where a page of this board's is: `path` starts with a slash. */
export const onBoard = (path: string): string => `${boardBase}${path}`;

/**
 * The board an address without one was opened on, once the server has said which: in the page, else in its list of
 * boards (`pinBoard`). A request from the page
 * names it from then: at such an address the server answers for its default board, which archiving this one changes,
 * and the page would read and write another board's data before it is sent on.
 */
let pinned: string | null = typeof document === "undefined" ? null : boardOfPage();

/** The board the server wrote in the page it served; null from Vite, or for a board that can't be opened. */
function boardOfPage(): string | null {
  return document.querySelector<HTMLMetaElement>('meta[name="board"]')?.content || null;
}

/** Takes the board the server says this page is on; the first answer stands. Returns the page's board. */
export function pinBoard(id: string): string {
  pinned ??= board ?? id;
  return pinned;
}

/** Whether requests know their board: the address names it, or the server has said. */
export const boardKnown = (): boolean => board !== null || pinned !== null;

/** Where a program path (`/api/…`, `/events`) of this board is: under the board's id once that is known. */
export const toBoard = (path: string): string => `${board || !pinned ? boardBase : boardBasePath(pinned)}${path}`;

/** This board's address, for prompts and links that are used outside this page. */
export const boardUrl = (): string => `${location.origin}${boardBase}`;

/** The path of the page that is open, as the router knows it: without the board. */
export const pagePath = (): string => splitBoardPath(location.pathname).path;

/**
 * The key of what this browser remembers about one board, such as folded columns or the last project. What is
 * about the user and not the board (the theme, panel widths) uses `storageKey`.
 */
export const boardStorageKey = (name: string): string => storageKey(board ? `${name}:${board}` : name);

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
