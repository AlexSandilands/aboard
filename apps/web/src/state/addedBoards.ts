import { BroughtBoards, storageKey } from "@repo/contracts";
import { create } from "zustand";

// What board files added and left to do by hand. The server keeps none of it, and following it leads away from the page
// (Add machine, another board's own pages), so this browser does, until the owner is done with it.

export interface AddedFromFile {
  /** Its import's own: the first board it made. */
  id: string;
  fileName: string;
  brought: BroughtBoards;
  /** False where the browser couldn't store it: it goes with the page, so nothing may lead to another one. */
  saved: boolean;
}

interface AddedBoardsState {
  /** The oldest first, from every tab. */
  added: readonly AddedFromFile[];
  /** The one this page added last. */
  here: string | null;
  keep: (fileName: string, brought: BroughtBoards) => void;
  /** The owner is done with that one; others stay. */
  done: (id: string) => void;
}

/**
 * Each has its own key, so tabs that add at once don't write over each other. The keys are the server's, not a board's:
 * the boards that came have their own pages, and it shows on each.
 */
const PREFIX = storageKey("added-boards:");

/** Stored data is untrusted, and may be another version's: what isn't a result is left out. */
function parse(key: string, raw: string | null): AddedFromFile[] {
  try {
    const stored = JSON.parse(raw ?? "null") as { fileName?: unknown; brought?: unknown } | null;
    const brought = BroughtBoards.safeParse(stored?.brought);
    if (typeof stored?.fileName !== "string" || !brought.success) return [];
    return [{ id: key.slice(PREFIX.length), fileName: stored.fileName, brought: brought.data, saved: true }];
  } catch {
    return [];
  }
}

function readStored(): AddedFromFile[] {
  if (typeof window === "undefined") return [];
  try {
    const { localStorage } = window;
    return Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) ?? "")
      .filter((key) => key.startsWith(PREFIX))
      .flatMap((key) => parse(key, localStorage.getItem(key)));
  } catch {
    // Storage is off.
    return [];
  }
}

function store(id: string, fileName: string, brought: BroughtBoards): boolean {
  try {
    window.localStorage.setItem(PREFIX + id, JSON.stringify({ fileName, brought }));
    return true;
  } catch {
    // Storage is off, or full.
    return false;
  }
}

const inOrder = (added: AddedFromFile[]) => added.toSorted((a, b) => a.brought.at.localeCompare(b.brought.at));

export const useAddedBoards = create<AddedBoardsState>()((set) => ({
  added: inOrder(readStored()),
  here: null,
  keep: (fileName, brought) => {
    const id = brought.boards[0]?.id ?? brought.at;
    const saved = store(id, fileName, brought);
    set(({ added }) => ({
      here: id,
      added: inOrder([...added.filter((a) => a.id !== id), { id, fileName, brought, saved }]),
    }));
  },
  done: (id) => {
    try {
      window.localStorage.removeItem(PREFIX + id);
    } catch {
      // Storage is off, so it isn't there either.
    }
    set(({ added }) => ({ added: added.filter((a) => a.id !== id) }));
  },
}));

/** The one to show: what was just added here, else the oldest, so one that comes from another tab doesn't take its place. */
export const shownFirst = ({ added, here }: Pick<AddedBoardsState, "added" | "here">): AddedFromFile | undefined =>
  added.find(({ id }) => id === here) ?? added[0];

/** Follows what other tabs added or are done with. What only this page has stays. */
const reread = () =>
  useAddedBoards.setState(({ added }) => ({ added: inOrder([...readStored(), ...added.filter((a) => !a.saved)]) }));

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key === null || event.key.startsWith(PREFIX)) reread();
  });
  // A page the browser kept and shows again, by Back, heard nothing meanwhile.
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) reread();
  });
}
