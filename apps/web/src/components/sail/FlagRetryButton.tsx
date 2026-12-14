import type { TaskDetail } from "@repo/contracts";
import { RotateCwIcon } from "lucide-react";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { useRetrySailRun } from "~/state/mutations";
import { useSailOverview, useSailRuns } from "~/state/queries";
import { flagRetryRun, retryTitle } from "./sail.logic";
import { useReadOnly } from "~/state/connection";

/**
 * Retry on the task's Sail flag, beside its Dismiss, when the flagged run's row would offer one: the flag's
 * message often says to retry, and the run row is further down. Retrying lifts the flag. Renders nothing otherwise.
 * Shared by the flag at the top of the panel and the Sail section's notice, so both offer the same actions.
 */
export function FlagRetryButton({ task }: { task: Pick<TaskDetail, "id" | "attention"> }) {
  const runs = useSailRuns({ taskId: task.id }).data ?? [];
  const autoPaused = useSailOverview().data?.autoPaused;
  const retry = useRetrySailRun();
  const readOnly = useReadOnly();
  const run = flagRetryRun(runs, task.attention, autoPaused);
  if (!run) return null;
  return (
    <Button
      size="xs"
      variant="outline"
      className="shrink-0"
      disabled={retry.isPending || readOnly}
      title={retryTitle(run)}
      onClick={() => retry.mutate(run.id)}
    >
      {retry.isPending ? <Spinner /> : <RotateCwIcon />}
      Retry
    </Button>
  );
}
