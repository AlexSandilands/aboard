import type { TaskDetail } from "@repo/contracts";
import { useMemo } from "react";

import { flaggedReview, splitRuns } from "~/components/review/rounds.logic";
import { useSailRuns } from "~/state/queries";
import { NO_RUNS, type SectionRuns } from "./sections.logic";

/** What the task's Sail runs add to its sections. Nothing until they have loaded. */
export function useSectionRuns({ id, attention }: Pick<TaskDetail, "id" | "attention">): SectionRuns {
  const runs = useSailRuns({ taskId: id }).data;
  return useMemo(() => {
    if (!runs) return NO_RUNS;
    const { reviews, others } = splitRuns(runs);
    return {
      others: others.length > 0,
      reviews: reviews.length > 0,
      reviewFlagged: flaggedReview(runs, attention) !== null,
    };
  }, [runs, attention]);
}
