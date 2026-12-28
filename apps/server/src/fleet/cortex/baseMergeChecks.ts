import { BaseMergeCheckResult, baseMergeJobId, PR_BASE_MERGE_CHECK_OPERATION } from "@repo/contracts";
import type { Services } from "../../services/types.ts";
import type { BaseMergeCheck, BaseMergeCheckOutcome } from "../../sail/types.ts";
import { operationMachine, type OperationFleet } from "./operationMachine.ts";
import type { RemoteWork } from "./remoteWork.ts";

// Cortex's side of Review PRs' base-merge check (docs/guide/sail.md#review-prs): Cortex has no checkout to ask git,
// so a machine with one reads how the PR's head moved and checks the merged head (fleet/runner/baseMergeOperation.ts). The
// machine that holds the task goes first, as its checkout is the one the task's work is in; otherwise any machine with
// the project's checkout that can take it.

/** How long a finished check answers again for the same move: every reviewer of the PR asks it, one after another. */
const KEEP_MS = 30 * 60_000;

export function createBaseMergeChecks(deps: {
  services: () => Services;
  /** Asked at each check: Cortex's Fleet is built after Sail is. */
  fleet: () => OperationFleet;
  work: () => Pick<RemoteWork, "taskless">;
  now?: () => number;
}): BaseMergeCheck {
  const now = deps.now ?? Date.now;
  /** Checks going or recently finished, by project and move, so a PR's reviewers share one (the verify step is long). */
  const kept = new Map<string, { at: number; outcome: Promise<BaseMergeCheckOutcome> }>();

  const run = async (request: Parameters<BaseMergeCheck>[0]): Promise<BaseMergeCheckOutcome> => {
    const services = deps.services();
    const task = services.tasks.summary(request.taskId);
    const machine = operationMachine(services, deps.fleet(), {
      projectId: request.projectId,
      taskId: request.taskId,
      prefer: task.hold?.machineId ?? null,
      capability: "baseMergeChecks",
    });
    const answer = await deps
      .work()
      .taskless(
        machine.machineId,
        { scope: "project", projectId: request.projectId },
        PR_BASE_MERGE_CHECK_OPERATION,
        request.args,
        { jobId: baseMergeJobId(request.args) },
      );
    return { machine: { id: machine.machineId, name: machine.name }, result: BaseMergeCheckResult.parse(answer) };
  };

  return (request) => {
    const at = now();
    for (const [k, entry] of kept) if (at - entry.at >= KEEP_MS) kept.delete(k);
    const key = JSON.stringify([request.projectId, request.args]);
    const hit = kept.get(key);
    if (hit) return hit.outcome;
    const outcome = run(request);
    const entry = { at, outcome };
    kept.set(key, entry);
    outcome.then(
      // Kept from when it finished: the verify step alone may take most of the time.
      () => (entry.at = now()),
      // A failure isn't kept: the next reviewer, or the next pass, asks again.
      () => kept.get(key) === entry && kept.delete(key),
    );
    return outcome;
  };
}
