import { MovedAwayDetails, type MovedAwayNow } from "@repo/contracts";
import { ApiError } from "~/lib/api";

export type TaskGone = { kind: "moved"; moved: MovedAwayNow } | { kind: "notFound" };

/**
 * Whether the server has said for certain that the open task is gone, which wins over any detail still cached: a
 * refetch that fails keeps the old detail, and the panel would go on showing a task nothing can save. Any other error
 * (offline, a server hiccup) keeps the cached detail up.
 */
export function taskGone(error: unknown): TaskGone | null {
  if (!(error instanceof ApiError) || error.code !== "NOT_FOUND") return null;
  const moved = MovedAwayDetails.safeParse(error.details);
  return moved.success ? { kind: "moved", moved: moved.data.movedAway } : { kind: "notFound" };
}
