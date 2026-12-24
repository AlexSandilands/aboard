import { SAIL_AUTO_ARCHIVE, SAIL_ORCHESTRATE, SAIL_START_PLANNED } from "./sail.ts";
import { SAIL_MERGE_EPIC_PRS } from "../delivery.ts";
import { SAIL_FIX_PRS, SAIL_REVIEW_PRS } from "../reviews/prReview.ts";

// Sets of built-in automations that make sense together, which the window that switches several on ticks at once.
// Nothing remembers a set: what it switched on is an ordinary switch afterwards.

export const AUTOMATION_SET_IDS = ["assist", "hands_off"] as const;
export type AutomationSetId = (typeof AUTOMATION_SET_IDS)[number];

interface SetItem {
  automation: string;
  /** What it does, in a line, for the list. */
  detail: string;
}

export interface AutomationSet {
  label: string;
  blurb: string;
  items: readonly SetItem[];
}

const PR_AND_ARCHIVE_ITEMS: readonly SetItem[] = [
  { automation: SAIL_REVIEW_PRS, detail: "An agent reviews the PRs your tasks open and comments on them." },
  { automation: SAIL_FIX_PRS, detail: "An agent fixes failing checks, conflicts and review findings on those PRs." },
  { automation: SAIL_AUTO_ARCHIVE, detail: "Archives tasks that have sat in Done a while." },
];

export const AUTOMATION_SETS: Record<AutomationSetId, AutomationSet> = {
  assist: {
    label: "Assist",
    blurb: "Agents review and fix the PRs your tasks open. They never start work or merge.",
    items: PR_AND_ARCHIVE_ITEMS,
  },
  hands_off: {
    label: "Hands-off",
    blurb: "Agents start the tasks you flag, keep them moving and merge ready PRs into epic branches.",
    items: [
      { automation: SAIL_START_PLANNED, detail: "Starts Planned tasks you flag for Sail." },
      { automation: SAIL_ORCHESTRATE, detail: "Keeps epics moving while their work is in flight." },
      {
        automation: SAIL_MERGE_EPIC_PRS,
        detail: "Merges ready PRs into epic branches. Its Into main setting is left as it is.",
      },
      ...PR_AND_ARCHIVE_ITEMS,
    ],
  },
};
