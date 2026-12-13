import type { AutopilotRun } from "@repo/contracts";
import { UsersIcon } from "lucide-react";
import { ProviderIcon } from "~/components/settings/agents/ProviderIcon";
import { cn } from "~/lib/utils";
import { runReviewer } from "./autopilot.logic";

/**
 * Who a Review PRs run reviewed as, on its row: the provider's mark and "Claude Code · opus", or how many reviewers
 * its hand-off gathered ("1 of 2" when some failed or stopped). Nothing for other automations.
 */
export function RunReviewerLabel({ run, className }: { run: AutopilotRun; className?: string }) {
  const who = runReviewer(run);
  if (!who) return null;
  if (who.kind === "handoff") {
    const partial = who.finished < who.reviewers;
    return (
      <span
        className={cn("flex shrink-0 items-center gap-1 text-muted-foreground", className)}
        title={
          partial
            ? `Handed on the reviews of ${who.finished} of ${who.reviewers} reviewers; the rest failed or stopped`
            : "Handed every reviewer's review on, once all of them had finished"
        }
      >
        <UsersIcon aria-hidden className="size-3.5" />
        {partial ? `${who.finished} of ${who.reviewers}` : who.reviewers}{" "}
        {who.reviewers === 1 ? "reviewer" : "reviewers"}
      </span>
    );
  }
  return (
    <span
      className={cn("flex min-w-0 shrink items-center gap-1 text-muted-foreground", className)}
      title={`Reviewed by ${who.label}`}
    >
      {who.provider ? <ProviderIcon id={who.provider} className="size-3.5" /> : null}
      <span className="truncate">{who.label}</span>
    </span>
  );
}
