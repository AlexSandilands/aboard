import type { SailActiveRun, TaskSummary } from "@repo/contracts";
import { Badge } from "~/components/ui/badge";
import { Spinner } from "~/components/ui/spinner";
import { useSailOverview, useTaskActiveRuns } from "~/state/queries";
import { activitiesText, sailActivities } from "./activity.logic";

/** On a card while a Sail run is working on the task. */
export function SailBadge({ task }: { task: TaskSummary }) {
  const runs = useTaskActiveRuns(task.id);
  return runs.length > 0 ? <ActiveRunBadge task={task} runs={runs} /> : null;
}

// Split out so only cards with a run in flight read the catalogue for an automation's name.
function ActiveRunBadge({ task, runs }: { task: TaskSummary; runs: readonly SailActiveRun[] }) {
  const automations = useSailOverview().data?.automations ?? [];
  const queued = runs.every((run) => run.status === "queued");
  const doing = activitiesText(sailActivities(runs, [task], automations)) + (queued ? " (queued)" : "");
  return (
    <Badge variant="info" size="sm" title={`Sail: ${doing}`}>
      <Spinner size="xs" aria-hidden role="presentation" />
      Sail
      <span className="sr-only">: {doing}</span>
    </Badge>
  );
}
