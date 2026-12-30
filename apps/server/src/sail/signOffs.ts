import { requestsWaiting, signedOffOn, type SignOffRequest, type TaskSummary } from "@repo/contracts";
import type { Services } from "../services/types.ts";
import { isPrLink, reviewPrsOn } from "./mergeGate.ts";
import { reviewedBase, taskPrReviewers } from "./prReviewers.ts";

/**
 * What PR reviewers ask the user to settle on the task's open pull requests and they haven't signed off
 * (docs/features/sail.md#sign-off), each once on its pull request, for the panel and get_task. Nothing while Review PRs is off for the task:
 * the merge gate asks no review then.
 */
export function awaitsSignOff(services: Services, task: TaskSummary): SignOffRequest[] {
  if (task.kind === "epic" || task.archivedAt !== null) return [];
  const open = task.links.filter(isPrLink).filter((l) => l.snapshot?.state === "open" || l.snapshot?.state === "draft");
  if (open.length === 0 || !reviewPrsOn(services, task)) return [];
  const runs = services.sail.runsForTask(task.id, 500);
  const slots = taskPrReviewers(services, task);
  return open.flatMap((link) =>
    requestsWaiting(
      runs,
      link.id,
      link.snapshot?.headOid,
      slots,
      reviewedBase(task, link),
      signedOffOn(task.signOffs, link.id),
    ).map((request) => ({ linkId: link.id, request })),
  );
}
