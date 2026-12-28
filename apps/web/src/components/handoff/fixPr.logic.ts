import {
  SAIL_FIX_PRS,
  fixRunKeyPrefix,
  runAgentWorking,
  type AttentionReason,
  type SailRun,
  type PrSailState,
  type TaskSummary,
  saysFixGaveUp,
} from "@repo/contracts";

/**
 * What Fix PRs is doing about a PR, as far as the board can tell, for the PR row's action slot. Null when it is off for
 * the task, or has nothing to say: it hasn't acted yet, or has done all it will, and the user's Fix in → is then the
 * useful button. It is fixing this PR while one of its Fix PRs runs for the link is queued or running, or handed the fix
 * to a T3 thread (a new one, or a nudge into the task's own) or a terminal session that is still working: those runs
 * end at once, long before the agent is done (`runAgentWorking`, as Fix PRs itself waits on them).
 */
export function prSailState(input: {
  /** Fix PRs resolves On for the task's epic, project or the board. */
  fixOn: boolean;
  /** The task's Sail runs (newest first), as far as they have loaded. */
  runs: ReadonlyArray<SailRun> | undefined;
  /** The task's links, where a run's T3 thread is. */
  task: Pick<TaskSummary, "links">;
  linkId: string;
  attention: ReadonlyArray<Pick<AttentionReason, "kind" | "message">>;
  /** The PR's number, which a gave-up message names. */
  prNumber: number | undefined;
  /** Now, in ms since the epoch; the clock's by default. */
  at?: number;
}): PrSailState | null {
  if (!input.fixOn) return null;
  const prefix = fixRunKeyPrefix(input.linkId);
  const at = input.at ?? Date.now();
  const working = (input.runs ?? []).some(
    (run) =>
      run.automation === SAIL_FIX_PRS &&
      !run.dryRun &&
      run.dedupeKey.startsWith(prefix) &&
      (run.status === "queued" || run.status === "running" || runAgentWorking(input.task, run, at)),
  );
  if (working) return "fixing";
  if (input.prNumber !== undefined) {
    const number = input.prNumber;
    if (input.attention.some((a) => a.kind === "sail" && saysFixGaveUp(a.message, number))) return "gave_up";
  }
  return null;
}

export const PR_SAIL_LABEL: Record<PrSailState, string> = {
  fixing: "Sail is fixing",
  gave_up: "Sail gave up",
};

/** What the card's Fix, an icon, says. `number` says which PR it is of, on a task with several. */
export function fixChipLabel(sail: PrSailState | null, number?: number): string {
  const pr = number === undefined ? "" : ` #${number}`;
  if (sail === "fixing") return `${PR_SAIL_LABEL.fixing}${pr}: fix it in a session instead`;
  if (sail === "gave_up") return `${PR_SAIL_LABEL.gave_up}${pr && ` on${pr}`}: fix it in a session instead`;
  return `Fix${pr} in a session`;
}

export const PR_SAIL_TITLE: Record<PrSailState, string> = {
  fixing: "Sail's Fix PRs is working on this pull request",
  gave_up: "Sail's Fix PRs gave up on this pull request: see the task's Needs attention",
};
