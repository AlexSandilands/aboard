import type { TaskDetail } from "@repo/contracts";
import { RotateCwIcon } from "lucide-react";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { useRetryAutopilotRun } from "~/state/mutations";
import { useAutopilotOverview, useAutopilotRuns } from "~/state/queries";
import { flagRetryRun, retryTitle } from "./autopilot.logic";

/**
 * Retry on the task's Autopilot flag, beside its Dismiss, when the flagged run's row would offer one: the flag's
 * message often says to retry, and the run row is further down. Retrying lifts the flag. Renders nothing otherwise.
 * Shared by the flag at the top of the panel and the Autopilot section's notice, so both offer the same actions.
 */
export function FlagRetryButton({ task }: { task: Pick<TaskDetail, "id" | "attention"> }) {
  const runs = useAutopilotRuns({ taskId: task.id }).data ?? [];
  const autoPaused = useAutopilotOverview().data?.autoPaused;
  const retry = useRetryAutopilotRun();
  const run = flagRetryRun(runs, task.attention, autoPaused);
  if (!run) return null;
  return (
    <Button
      size="xs"
      variant="outline"
      className="shrink-0"
      disabled={retry.isPending}
      title={retryTitle(run)}
      onClick={() => retry.mutate(run.id)}
    >
      {retry.isPending ? <Spinner /> : <RotateCwIcon />}
      Retry
    </Button>
  );
}
