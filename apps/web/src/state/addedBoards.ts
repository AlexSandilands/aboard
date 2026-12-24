import { BroughtBoards, storageKey } from "@repo/contracts";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

// What the last board file added and left to do by hand. The server keeps none of it, and following it leads away from
// the page (Add machine, another board's own pages), so this browser does, until the owner is done with it.

interface AddedFromFile {
  fileName: string;
  brought: BroughtBoards;
}

interface AddedBoardsState {
  added: AddedFromFile | null;
  keep: (added: AddedFromFile) => void;
  done: () => void;
}

/** Never throws: a browser that can't store it still shows it while the page is open. */
const storage = createJSONStorage(() => ({
  getItem: (key) => window.localStorage.getItem(key),
  removeItem: (key) => window.localStorage.removeItem(key),
  setItem: (key, value) => {
    try {
      window.localStorage.setItem(key, value);
    } catch {
      // Private mode, or full.
    }
  },
}));

export const useAddedBoards = create<AddedBoardsState>()(
  persist(
    (set) => ({
      added: null,
      keep: (added) => set({ added }),
      done: () => set({ added: null }),
    }),
    {
      // The server's, not a board's: the boards that came have their own pages, and it shows on each.
      name: storageKey("added-boards"),
      storage,
      partialize: ({ added }) => ({ added }),
      // Stored data is untrusted, and may be another version's.
      merge: (persisted, current) => {
        const stored = (persisted as Partial<AddedBoardsState> | undefined)?.added;
        const brought = BroughtBoards.safeParse(stored?.brought);
        return stored && typeof stored.fileName === "string" && brought.success
          ? { ...current, added: { fileName: stored.fileName, brought: brought.data } }
          : current;
      },
    },
  ),
);
