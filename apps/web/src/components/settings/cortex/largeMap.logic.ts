// The large map: whether it is open, and what is over it.
import type { Size } from "./mapLayout.logic";

export interface LargeMap {
  open: boolean;
  /** The settings of what is picked, in a panel over the map. */
  settings: boolean;
}

export const SHUT: LargeMap = { open: false, settings: false };

export type LargeMapStep =
  | { to: "open"; settings: boolean }
  /** Something on the map was picked, also the one that was already. */
  | { to: "pick" }
  | { to: "close-settings" }
  /** Escape: the nearest layer only. */
  | { to: "back" }
  | { to: "close" };

export function nextLargeMap(now: LargeMap, step: LargeMapStep): LargeMap {
  if (step.to === "open") return { open: true, settings: step.settings };
  if (!now.open) return now;
  switch (step.to) {
    case "pick":
      return { open: true, settings: true };
    case "close-settings":
      return { open: true, settings: false };
    case "back":
      return now.settings ? { open: true, settings: false } : SHUT;
    case "close":
      return SHUT;
  }
}

/** The settings' panel, with the gap beside it. */
export const PANEL = 432;
/** Narrower than this, the settings take the whole map. */
const BESIDE_FROM = 720;

export const settingsCoverAll = (view: Size | null) => view !== null && view.width < BESIDE_FROM;

/** How much of the map's right side the settings hide. Where they hide all of it, the map stays as it is behind them. */
export const coveredBy = ({ open, settings }: LargeMap, view: Size | null): number =>
  open && settings && view !== null && !settingsCoverAll(view) ? PANEL : 0;
