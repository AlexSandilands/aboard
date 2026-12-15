import { AppError } from "../errors.ts";

// One merge per task at a time (docs/decisions/0034-cortex-reaches-github-through-its-own-app.md): the Merge button,
// merge_task_pr and Sail each claim the task before they ask the host to merge, and a hand-over is refused while the
// claim stands. Kept in memory only: after a restart the next poll shows whether a merge landed, and the host's
// head check (`expectedHeadOid`) still keeps a head from being merged twice.

export interface MergeClaims {
  /**
   * Claims the task's merge for `by` ("the Merge button"), until the returned function is called. Throws CONFLICT,
   * naming who has it, while another merge of the task is going.
   */
  claim(taskId: string, by: string, label: string): () => void;
  /** Who is merging the task now, or null. */
  holder(taskId: string): string | null;
}

export function createMergeClaims(): MergeClaims {
  const claims = new Map<string, { by: string; token: symbol }>();
  return {
    claim(taskId, by, label) {
      const going = claims.get(taskId);
      if (going) {
        throw new AppError("CONFLICT", `${label}'s pull request is already being merged by ${going.by}`);
      }
      const token = Symbol(by);
      claims.set(taskId, { by, token });
      return () => {
        // Only its own claim: one released twice mustn't end the next merge's.
        if (claims.get(taskId)?.token === token) claims.delete(taskId);
      };
    },
    holder: (taskId) => claims.get(taskId)?.by ?? null,
  };
}
