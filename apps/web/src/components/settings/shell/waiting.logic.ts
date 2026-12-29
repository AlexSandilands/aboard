import type { SettingsPageId } from "./settingsNav.logic";

/** What waits on the user in Settings: how much of it each page has. A page with nothing has no entry. */
export type WaitingCounts = Partial<Record<SettingsPageId, number>>;

export function waitingCounts({ suggestions, asks }: { suggestions: number; asks: number }): WaitingCounts {
  return {
    ...(suggestions > 0 ? { skills: suggestions } : {}),
    ...(asks > 0 ? { devices: asks } : {}),
  };
}

export interface SettingsMark {
  tone: "info" | "warning";
  label: string;
}

/**
 * The one dot on the sidebar's Settings button, and what it stands for. A device that waits to be answered takes it over
 * from what isn't set up, which can wait; its name says both.
 */
export function settingsMark({ asks, notSetUp }: { asks: number; notSetUp: boolean }): SettingsMark | null {
  const asking =
    asks === 0 ? null : asks === 1 ? "a device asks to manage Cortex" : `${asks} devices ask to manage Cortex`;
  const label = [asking, notSetUp ? "not everything is set up yet" : null].filter(Boolean).join(", ");
  return label ? { tone: asking ? "info" : "warning", label } : null;
}
