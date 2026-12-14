import { create } from "zustand";
import { nextPhase, type ConnectionEvent, type ConnectionPhase } from "./connection.logic";

interface ConnectionStore {
  phase: ConnectionPhase;
  send: (event: ConnectionEvent) => void;
}

/** An open cloud board's connection. It stays `opening` on a board served from the user's computer. */
export const useConnection = create<ConnectionStore>()((set) => ({
  phase: "opening",
  send: (event) => set((s) => ({ phase: nextPhase(s.phase, event) })),
}));

const offline = (s: ConnectionStore) => s.phase === "offline";

/** Whether the board shows what it last knew and takes no edits until it has reconnected. */
export const useReadOnly = (): boolean => useConnection(offline);
export const isReadOnly = (): boolean => offline(useConnection.getState());
