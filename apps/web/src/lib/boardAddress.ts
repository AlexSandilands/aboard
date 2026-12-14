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

/** Where something of this board's is: `path` starts with a slash. */
export const onBoard = (path: string): string => `${boardBase}${path}`;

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
