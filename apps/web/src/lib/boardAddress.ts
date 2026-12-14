import { boardBasePath, splitBoardPath, storageKey } from "@repo/contracts";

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
