import {
  BOARD_ACTOR,
  REVIEW_DONE_NEXT,
  REVIEW_LIMIT_NEXT,
  reviewIsDone,
  reviewWantsAnotherRound,
  SubmitReviewInput,
  type FindingStatus,
  type TaskReviewSummary,
} from "@repo/contracts";
import { renderTranscript } from "../../mcp/format.ts";
import { openRoundInstructions } from "../../mcp/reviewRound.ts";
import { plural } from "../text.ts";
import { action } from "../types.ts";
import { brief, changedText, type TaskBrief } from "./brief.ts";

interface Resolved {
  task: TaskBrief;
  finding: { label: string; status: FindingStatus };
  review: TaskReviewSummary | null;
  /** The round that waits for its reviewer, and whether the board opened it. */
  open: { round: number; byBoard: boolean } | null;
  /** A machine has the task, whose reviewer can read its code. */
  held: boolean;
}

/** What comes after a finding was resolved, for the agent that did it. */
function nextText({ task, review, open, held }: Resolved): string {
  const gating = review ? review.open.blocking + review.open.major : 0;
  const stillOpen = `${gating} blocking/major finding${gating === 1 ? "" : "s"} still open.`;
  if (gating > 0) return reviewIsDone(review) ? `${stillOpen} ${REVIEW_LIMIT_NEXT}` : stillOpen;
  if (review?.state === "pending") {
    // The board opens the next round when the last gating finding is resolved (services/reviews.ts).
    const by = open?.byBoard ? "The board opened" : "There is";
    return `No blocking or major findings are open. ${by} review round ${open?.round}: call start_review("${task.number}") for its reviewer brief and run it with a fresh reviewer. Hold the PR until the loop ends.`;
  }
  if (reviewWantsAnotherRound(review) && held) {
    // A round runs only for a task on a machine, whose reviewer reads the code there (ADR 0042).
    return `No blocking or major findings are open. Call start_review("${task.number}") for the next round with a fresh reviewer.`;
  }
  if (reviewIsDone(review)) return `No blocking or major findings are open. ${REVIEW_DONE_NEXT}`;
  return "No blocking or major findings are open.";
}

export const reviewActions = [
  action("review start", {
    run: (args, on) => {
      const { services, actor } = on;
      const id = services.tasks.resolveId(args.task);
      const { round } = services.reviews.openRound(id, { trigger: "manual", actor: actor(args.actor) });
      // The same words for both: they are for the agent that runs the round, whoever hands them over.
      return { task: brief(on, id), round, instructions: openRoundInstructions(services, id) };
    },
    text: ({ task, round, instructions }) => `Round ${round} is open on ${task.number}.\n\n${instructions ?? ""}`,
  }),

  action("review submit", {
    run: (args, on) => {
      const { services, actor } = on;
      const id = services.tasks.resolveId(args.task);
      const input = SubmitReviewInput.parse({
        round: args.round,
        summary: args.summary,
        headSha: args.headSha,
        findings: args.findings ?? [],
      });
      // The reviewer usually runs in the same client as the implementer; the suffix tells them apart in the log.
      const { round, findings } = services.reviews.submit(id, input, args.actor?.trim() || `${actor()} (reviewer)`);
      const { review } = services.tasks.summary(id);
      return { task: brief(on, id), round, findings, ended: reviewIsDone(review) ? (review?.state ?? null) : null };
    },
    text: ({ task, round, findings, ended }, { over }) => {
      const counts = new Map<string, number>();
      for (const f of findings) counts.set(f.severity, (counts.get(f.severity) ?? 0) + 1);
      const tally = findings.length ? [...counts].map(([severity, n]) => `${n} ${severity}`).join(", ") : "no findings";
      const recorded = `Recorded round ${round} on ${task.number}: ${tally}.`;
      if (over === "cli") return ended ? `${recorded} That ends its review.` : recorded;
      // Only the implementer opens the PR, but the reviewer's reply is how it learns the loop ended.
      const ending = !ended
        ? ""
        : ended === "stuck"
          ? " No further round is allowed: add that the implementing agent should fix what it can, then open the pull request, listing the findings still open in its description, unless the user asked it not to, and link it. If a pull request is already linked it should push to it instead."
          : " No further round is needed: add that the review loop is done and the implementing agent should open the pull request now, unless the user asked it not to, and link it (or push to the pull request already linked).";
      return `${recorded} Reply to the implementing agent with this tally; it reads the findings from the board.${ending}`;
    },
  }),

  action("review resolve", {
    run: (args, on): Resolved => {
      const { services, actor } = on;
      const id = services.tasks.resolveId(args.task);
      const { label, status } = services.reviews.resolveFinding(
        id,
        args.finding,
        { status: args.status, ...(args.note !== undefined ? { note: args.note } : {}) },
        actor(args.actor),
      );
      const { review, hold } = services.tasks.summary(id);
      const latest = review?.state === "pending" ? services.reviews.list(id).at(-1) : undefined;
      return {
        task: brief(on, id),
        finding: { label, status },
        review,
        open: latest ? { round: latest.round, byBoard: latest.openedBy === BOARD_ACTOR } : null,
        held: hold !== null,
      };
    },
    text: (data, on) => {
      const { task, finding, review, open } = data;
      const marked = `${finding.label} marked ${finding.status}.`;
      if (on.over === "mcp") return changedText(on, task, `${marked} ${nextText(data)}`);
      const left = review ? review.open.blocking + review.open.major : 0;
      if (left > 0) return `${marked} ${plural(left, "blocking or major finding")} still open.`;
      return open ? `${marked} Review round ${open.round} waits for its reviewer.` : marked;
    },
  }),

  action("sessions show", {
    run: ({ task, session, offset }, { services, ctx, onlyMachine }) =>
      ctx.integrations.sessionTranscript(services.tasks.resolveId(task), {
        session,
        offset,
        ...(onlyMachine ? { machineId: onlyMachine } : {}),
      }),
    text: renderTranscript,
  }),
];
