import { createJSONStorage, type StateStorage } from "zustand/middleware";
import { boardRemembers, boardStorageKey } from "./boardAddress";

/**
 * Where a store keeps what this browser remembers about the page's board: under the board's id (`boardStorageKey`). While that isn't
 * known, nothing is read or kept: the name in the address is lost with a rename, and another board can have it later. The store reads
 * again then (`onBoardFound`).
 */
export const boardStorage = <S>() =>
  createJSONStorage<S>((): StateStorage => {
    const storage = window.localStorage;
    return {
      getItem: (name) => (boardRemembers() ? storage.getItem(boardStorageKey(name)) : null),
      setItem: (name, value) => {
        if (boardRemembers()) storage.setItem(boardStorageKey(name), value);
      },
      removeItem: (name) => {
        if (boardRemembers()) storage.removeItem(boardStorageKey(name));
      },
    };
  });
