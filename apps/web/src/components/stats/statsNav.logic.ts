import type { StatsResponse } from "@repo/contracts";
import { isQuiet, runsByAutomation } from "./stats.logic";

/**
 * The Stats page's sections and chart cards, in page order: the page draws its sections in this order, and the rail
 * lists them (docs/features/stats.md). Rail labels don't name the period, so they read the same at any width.
 */
const SECTIONS = {
  // Not a chart of the period: each enabled provider's quota now, shown only when a provider is enabled.
  limits: { label: "Plan limits", cards: {} },
  throughput: {
    label: "Throughput",
    cards: {
      "created-finished": "Created and finished",
      "by-label": "Finished by label",
      "by-tier": "Finished by model tier",
    },
  },
  tokens: {
    label: "Tokens & cost",
    cards: {
      cost: "Estimated cost",
      "by-kind": "Tokens by kind",
      "cost-by-model": "Cost by model",
      "cost-by-harness": "Cost by harness",
      "board-runs": "Cost of the board's runs",
      "top-tasks": "Top tasks by cost",
    },
  },
  models: { label: "Models", cards: { compared: "Models compared" } },
  "cycle-time": { label: "Cycle time", cards: { median: "Median cycle time" } },
  flow: {
    label: "Flow",
    cards: {
      "median-time": "Median time in status",
      "average-time": "Average time in status",
      "open-tasks": "Open tasks",
    },
  },
  prs: {
    label: "PRs, commits and reviews",
    cards: { merged: "PRs merged", commits: "Commits", "review-rounds": "Review rounds", findings: "Review findings" },
  },
  "pr-flow": {
    label: "PR flow",
    cards: { "open-to-merged": "Open to merged", "sail-rounds": "Sail rounds", "gave-up": "Sail gave up" },
  },
  sessions: { label: "Sessions", cards: { started: "Sessions started", "by-harness": "Sessions by harness" } },
  sail: { label: "Sail", cards: { outcomes: "Runs by outcome", "by-automation": "Runs by automation", cost: "Cost" } },
  fleet: { label: "Fleet", cards: { where: "Where work ran" } },
  friction: {
    label: "Friction",
    cards: { steps: "Blocked and skipped steps", attention: "Asks for attention", stalls: "Stalls and restarts" },
  },
} as const satisfies Record<string, { label: string; cards: Record<string, string> }>;

type SectionKey = keyof typeof SECTIONS;
/** The element ids on the page, and the URL hash a rail jump sets. A card's is its section's and its own segment. */
export type StatsSectionId = `stats.${SectionKey}`;
export type StatsCardId = {
  [Key in SectionKey]: `stats.${Key}.${keyof (typeof SECTIONS)[Key]["cards"] & string}`;
}[SectionKey];

export interface StatsCard {
  id: StatsCardId;
  label: string;
}
export interface StatsSection {
  id: StatsSectionId;
  label: string;
  cards: ReadonlyArray<StatsCard>;
}

export const STATS_SECTIONS: ReadonlyArray<StatsSection> = Object.entries(SECTIONS).map(([key, section]) => ({
  id: `stats.${key as SectionKey}`,
  label: section.label,
  cards: Object.entries(section.cards).map(([card, label]) => ({ id: `stats.${key}.${card}` as StatsCardId, label })),
}));

/** The section with this id. */
export function statsSection(id: StatsSectionId): StatsSection {
  return STATS_SECTIONS.find((section) => section.id === id)!;
}

/** The section a section or card id belongs to, or null for an id that isn't one of the page's. */
export function statsSectionOf(id: string): StatsSection | null {
  return STATS_SECTIONS.find((section) => section.id === id || section.cards.some((card) => card.id === id)) ?? null;
}

/** What the page shows beyond the stats response: Plan limits when a provider is enabled. */
export interface StatsNavExtras {
  planLimits?: boolean;
}

/**
 * The sections the page has for this response, in page order: Plan limits only when a provider is enabled, Fleet
 * only when the board has machines set up (and so not while the stats load). The rail lists these, and search looks
 * through them.
 */
export function visibleStatsSections(
  data: Pick<StatsResponse, "machines"> | null | undefined,
  { planLimits = false }: StatsNavExtras = {},
): ReadonlyArray<StatsSection> {
  return STATS_SECTIONS.filter((section) => {
    if (section.id === "stats.limits") return planLimits;
    return section.id !== "stats.fleet" || (data?.machines.length ?? 0) > 0;
  });
}

/** Whether the page draws its charts for this response: not while loading, and not when nothing happened. */
export function hasStatsCharts(data: Pick<StatsResponse, "series"> | null | undefined): boolean {
  return !!data && !isQuiet(data.series);
}

/**
 * The cards the page draws in a section for this response, for the rail to list: none when it draws no charts,
 * Runs by automation only when some automation ran, and none for Fleet on a board without machines.
 */
export function visibleStatsCards(
  section: StatsSection,
  data: Pick<StatsResponse, "series" | "machines"> | null | undefined,
): ReadonlyArray<StatsCard> {
  if (!data || !hasStatsCharts(data)) return [];
  if (section.id === "stats.fleet" && data.machines.length === 0) return [];
  return section.cards.filter(
    (card) => card.id !== "stats.sail.by-automation" || runsByAutomation(data.series).length > 0,
  );
}

/** A section or card as the rail's search lists it: its label, with where it sits on the page beneath. */
export interface StatsSearchEntry {
  id: StatsSectionId | StatsCardId;
  kind: "section" | "card";
  label: string;
  /** "Section" for a section; a card's section. */
  location: string;
}

const normalize = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();

/** Where a word sits in a label: the whole label, its start, the start of one of its words, or anywhere in it. */
function labelRank(label: string, word: string): number | null {
  if (label === word) return 0;
  if (label.startsWith(word)) return 1;
  if (label.includes(` ${word}`) || label.includes(`-${word}`)) return 2;
  return label.includes(word) ? 3 : null;
}

/**
 * The sections and drawn cards matching `query`, best first; ties keep page order. Every word typed has to match the
 * label or, a weaker match, the section a card is in, so "cost" finds Estimated cost above Tokens by kind. An entry
 * ranks by its worst-matching word. An empty query, or a response with no charts, matches nothing.
 */
export function searchStatsNav(
  data: Pick<StatsResponse, "series" | "machines"> | null | undefined,
  query: string,
  extras: StatsNavExtras = {},
): StatsSearchEntry[] {
  const words = normalize(query).split(" ").filter(Boolean);
  if (words.length === 0 || !hasStatsCharts(data)) return [];
  const entries: StatsSearchEntry[] = visibleStatsSections(data, extras).flatMap((section) => [
    { id: section.id, kind: "section" as const, label: section.label, location: "Section" },
    ...visibleStatsCards(section, data).map((card) => ({
      id: card.id,
      kind: "card" as const,
      label: card.label,
      location: section.label,
    })),
  ]);
  const matches: { entry: StatsSearchEntry; rank: number; order: number }[] = [];
  entries.forEach((entry, order) => {
    const label = normalize(entry.label);
    // A section's own location says nothing about it, so it matches on its label alone.
    const location = entry.kind === "section" ? "" : normalize(entry.location);
    let rank = 0;
    for (const word of words) {
      const wordMatch = labelRank(label, word) ?? (location.includes(word) ? 4 : null);
      if (wordMatch === null) return;
      rank = Math.max(rank, wordMatch);
    }
    if (words.length > 1) rank = Math.min(rank, labelRank(label, words.join(" ")) ?? rank);
    matches.push({ entry, rank, order });
  });
  matches.sort((a, b) => a.rank - b.rank || a.order - b.order);
  return matches.map((match) => match.entry);
}
