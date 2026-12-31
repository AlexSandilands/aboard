import { useEffect } from "react";

// What somebody types or puts together here is kept in memory until it is saved, so it goes when another page takes this
// one's place. The desktop app asks before the command line does that (docs/features/desktop.md#commands-from-a-terminal).

const held = new Set<symbol>();

/** Says that something here isn't saved, until the function it returns is called. */
export function holdDraft(): () => void {
  const draft = Symbol("draft");
  held.add(draft);
  return () => void held.delete(draft);
}

export type Field = { value: string; defaultValue: string };

/**
 * Whether leaving the page could lose something. `focused` is the field somebody is in: one that saves as it is left and
 * keeps its text to itself (`defaultValue`) isn't held by anything else.
 */
export const holdsDrafts = (focused: Field | null): boolean =>
  held.size > 0 || (focused !== null && focused.value !== focused.defaultValue);

export function focusedField(): Field | null {
  const at = document.activeElement;
  return at instanceof HTMLInputElement || at instanceof HTMLTextAreaElement ? at : null;
}

/**
 * For an editor that isn't in a dialog, which all count while they are open: whether it has something unsaved. Every
 * new one needs it, or `app show` drops what it holds.
 */
export function useHoldsDraft(holds: boolean): void {
  useEffect(() => (holds ? holdDraft() : undefined), [holds]);
}

/** The same for as long as it is mounted: the dialogs' own. */
export function HoldsDraft(): null {
  useHoldsDraft(true);
  return null;
}

/** For work that outlives the control it was typed in, such as a new step on its way to the server: whether `store` has any. */
export function holdDraftsOf<S>(
  store: { getState: () => S; subscribe: (listener: (state: S) => void) => unknown },
  holds: (state: S) => boolean,
): void {
  let letGo: (() => void) | null = null;
  const look = (state: S) => {
    if (holds(state)) {
      letGo ??= holdDraft();
    } else {
      letGo?.();
      letGo = null;
    }
  };
  look(store.getState());
  store.subscribe(look);
}

/** For a save that is no mutation of TanStack Query's, which count by themselves: holds until it has gone through or failed. */
export function holdDraftUntil<T>(save: Promise<T>): Promise<T> {
  return save.finally(holdDraft());
}
