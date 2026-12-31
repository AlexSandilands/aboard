import {
  type MachineBoardAccess,
  type ProviderAttention,
  type ProviderId,
  PROVIDERS,
  remindsOf,
} from "@repo/contracts";
import type { SettingsPageId } from "./settingsNav.logic";

/** What waits on the user in Settings: how much of it each page has. A page with nothing has no entry. */
export type WaitingCounts = Partial<Record<SettingsPageId, number>>;

export function waitingCounts({ suggestions, asks }: { suggestions: number; asks: number }): WaitingCounts {
  return {
    ...(suggestions > 0 ? { skills: suggestions } : {}),
    ...(asks > 0 ? { devices: asks } : {}),
  };
}

const TROUBLE: Record<ProviderAttention, string> = {
  cli: "doesn't work",
  login: "isn't signed in",
  board: "has no board access",
};

/** "Codex on bluesun isn't signed in". */
export const troubleText = (provider: ProviderId, machineName: string, trouble: ProviderAttention): string =>
  `${PROVIDERS[provider].label} on ${machineName} ${TROUBLE[trouble]}`;

/**
 * What the agents on the machines need from the user, in a few words: "Codex on bluesun has no board access", or how many
 * do. Null for nothing, or nothing they want to be reminded of.
 */
export function providerTrouble(machines: readonly MachineBoardAccess[]): string | null {
  const all = machines.flatMap(({ machineName, providers }) =>
    providers.flatMap((access) => {
      const trouble = remindsOf(access);
      return trouble ? [troubleText(access.provider, machineName, trouble)] : [];
    }),
  );
  return all.length > 1 ? `${all.length} agents on your machines need attention` : (all[0] ?? null);
}

const NOT_SET_UP = "Not set up yet";

/** The pages with a warning dot, and what each stands for. */
export type PageMarks = ReadonlyMap<SettingsPageId, string>;

/** `trouble`: `providerTrouble`. Agents that were never set up say so, which is more than what is wrong with one. */
export function pageMarks(notSetUp: ReadonlySet<SettingsPageId>, trouble: string | null): PageMarks {
  const marks = new Map<SettingsPageId, string>([...notSetUp].map((page) => [page, NOT_SET_UP]));
  if (trouble && !marks.has("providers")) marks.set("providers", trouble);
  return marks;
}

/** What the one dot for all the pages stands for, where they are behind a menu. Null without a mark. */
export function marksLabel(marks: PageMarks): string | null {
  const said = [...new Set(marks.values())].map((mark) =>
    mark === NOT_SET_UP ? "Some pages aren't set up yet" : mark,
  );
  return said.join(". ") || null;
}

export interface SettingsMark {
  tone: "info" | "warning";
  label: string;
}

/**
 * The one dot on the sidebar's Settings button, and what it stands for. A device that waits to be answered takes it over
 * from what isn't set up or is wrong with an agent, which can wait; its name says all of it.
 */
export function settingsMark({
  asks,
  notSetUp,
  trouble,
}: {
  asks: number;
  notSetUp: boolean;
  trouble: string | null;
}): SettingsMark | null {
  const asking =
    asks === 0 ? null : asks === 1 ? "a device asks to manage Cortex" : `${asks} devices ask to manage Cortex`;
  const label = [asking, notSetUp ? "not everything is set up yet" : null, trouble].filter(Boolean).join(", ");
  return label ? { tone: asking ? "info" : "warning", label } : null;
}
