import { SAIL_ALL_RUNS } from "@repo/contracts";
import { create } from "zustand";
import type { RunHistorySearch } from "~/components/sail/runHistory.logic";

interface RunsWindowState {
  open: boolean;
  /** An automation's key, or `SAIL_ALL_RUNS`. */
  automation: string;
  search: RunHistorySearch;
  show: (automation?: string, search?: RunHistorySearch) => void;
  setAutomation: (automation: string) => void;
  setSearch: (search: RunHistorySearch) => void;
  /** Leaves what it showed in place, so the window doesn't empty while it closes. */
  close: () => void;
}

/** Sail's run history, in a window over whatever is open: Settings, or the board. */
export const useRunsWindow = create<RunsWindowState>()((set) => ({
  open: false,
  automation: SAIL_ALL_RUNS,
  search: {},
  show: (automation = SAIL_ALL_RUNS, search = {}) => set({ open: true, automation, search }),
  setAutomation: (automation) => set({ automation }),
  setSearch: (search) => set({ search }),
  close: () => set({ open: false }),
}));
