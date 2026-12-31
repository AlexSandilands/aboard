import { create } from "zustand";
import { holdDraftsOf, holdDraftUntil } from "~/lib/drafts";
import { withoutPlace, type RunOnPlace } from "./runOn.logic";

/** What the choice is saved on: one task's Run on, or the project's Runs on. */
export type RunOnTarget = { kind: "task"; taskId: string; label: string } | { kind: "project"; name: string };

export interface PendingChoice {
  /** When the clone was started: a view of the machine read after it says how the clone went. */
  since: number;
  machineId: string;
  projectId: string;
  target: RunOnTarget;
}

/** The choices that wait for a clone. */
export const usePending = create<{
  pending: PendingChoice[];
  add: (choice: Omit<PendingChoice, "since">) => void;
  remove: (choice: PendingChoice) => void;
  forget: (place: RunOnPlace) => void;
}>((set) => ({
  pending: [],
  add: (choice) => set((s) => ({ pending: [...withoutPlace(s.pending, choice), { ...choice, since: Date.now() }] })),
  remove: (choice) => set((s) => ({ pending: s.pending.filter((p) => p !== choice) })),
  forget: (place) => set((s) => ({ pending: withoutPlace(s.pending, place) })),
}));
holdDraftsOf(usePending, ({ pending }) => pending.length > 0);

/** The clone is done: the choice waits no longer and is saved. It counts as unsaved until the server has answered. */
export function savePending(
  choice: PendingChoice,
  save: (choice: PendingChoice) => Promise<unknown>,
): Promise<unknown> {
  const saved = holdDraftUntil(save(choice));
  usePending.getState().remove(choice);
  return saved;
}
