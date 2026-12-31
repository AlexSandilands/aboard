import type { TaskDetail } from "@repo/contracts";
import { useMemo } from "react";

import { flaggedReview, splitRuns } from "~/components/review/rounds.logic";
import { useSailRuns } from "~/state/queries";
import { useSectionLayout } from "~/state/ui";
import { shownBlocks } from "./pageLayout.logic";
import { NO_RUNS, type SectionRuns } from "./sections.logic";

const UNKNOWN_RUNS: SectionRuns = { ...NO_RUNS, unknown: true };

/** Whether the user's layout has the Reviews section, which Customize sections can hide. */
export function useReviewsShown(): boolean {
  const layout = useSectionLayout();
  return shownBlocks(layout, []).some((block) => block.sections.includes("review"));
}

/** What the task's Sail runs add to its sections. Nothing until they have loaded. */
export function useSectionRuns({ id, attention }: Pick<TaskDetail, "id" | "attention">): SectionRuns {
  const runs = useSailRuns({ taskId: id }).data;
  const reviewsShown = useReviewsShown();
  return useMemo(() => {
    if (!runs) return UNKNOWN_RUNS;
    const { reviews, others } = splitRuns(runs, reviewsShown);
    return {
      others: others.length > 0,
      reviews: reviews.length > 0,
      reviewFlagged: reviewsShown && flaggedReview(runs, attention) !== null,
    };
  }, [runs, attention, reviewsShown]);
}
