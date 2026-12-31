import type { SailActiveRun, TaskSummary } from "@repo/contracts";
import { SailTile } from "~/components/sessions/WorkingTile";
import { useSailOverview, useTaskActiveRuns } from "~/state/queries";
import { activitiesText, sailActivities } from "./activity.logic";

/** On a card while a Sail run is on the task. `working` is whether one has started and its machine is there (`isSailWorking`). */
export function SailBadge({ task, working }: { task: TaskSummary; working: boolean }) {
  const runs = useTaskActiveRuns(task.id);
  return runs.length > 0 ? <ActiveRunBadge task={task} runs={runs} working={working} /> : null;
}

// Split out so only cards with a run in flight read the catalogue for an automation's name.
function ActiveRunBadge({
  task,
  runs,
  working,
}: {
  task: TaskSummary;
  runs: readonly SailActiveRun[];
  working: boolean;
}) {
  const automations = useSailOverview().data?.automations ?? [];
  const queued = runs.every((run) => run.status === "queued");
  const doing = activitiesText(sailActivities(runs, [task], automations)) + (queued ? " (queued)" : "");
  return (
    <span className="flex shrink-0" title={`Sail: ${doing}`}>
      <span aria-hidden className="flex">
        <SailTile state={working ? "working" : queued ? "queued" : "away"} />
      </span>
      <span className="sr-only">Sail: {doing}</span>
    </span>
  );
}
