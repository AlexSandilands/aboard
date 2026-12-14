import { create } from "zustand";
import { nextPhase, type ConnectionEvent, type ConnectionPhase } from "./connection.logic";

interface ConnectionStore {
  phase: ConnectionPhase;
  /** The board is archived: its server is there, and refuses every change to it. */
  archived: boolean;
  send: (event: ConnectionEvent) => void;
  setArchived: (archived: boolean) => void;
}

/** An open cloud board's connection. It stays `opening` on a board served from the user's computer. */
export const useConnection = create<ConnectionStore>()((set) => ({
  phase: "opening",
  archived: false,
  send: (event) => set((s) => ({ phase: nextPhase(s.phase, event) })),
  setArchived: (archived) => set({ archived }),
}));

const offline = (s: ConnectionStore) => s.phase === "offline";
const readOnly = (s: ConnectionStore) => offline(s) || s.archived;

/** Whether the board takes no edits: it is archived, or shows what it last knew until it has reconnected. */
export const useReadOnly = (): boolean => useConnection(readOnly);
export const isReadOnly = (): boolean => readOnly(useConnection.getState());

/** Whether the server can't be reached. What is the server's and not the board's goes by this one. */
export const useOffline = (): boolean => useConnection(offline);
export const isOffline = (): boolean => offline(useConnection.getState());
