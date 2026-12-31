import type { SailActiveRun, TaskSummary } from "@repo/contracts";
import { SailTile } from "~/components/sessions/WorkingTile";
import { useSailOverview, useTaskActiveRuns } from "~/state/queries";
import { activitiesText, sailActivities } from "./activity.logic";

interface SailBadgeProps {
  task: TaskSummary;
  /** Whether a run has started and its machine is there (`isSailWorking`). */
  working: boolean;
  /** On a line where the badge may give up its word: how readily, as a flex-shrink. The tile always stays. */
  wordShrink?: number;
}

/** On a card while a Sail run is on the task. */
export function SailBadge(props: SailBadgeProps) {
  const { task } = props;
  const runs = useTaskActiveRuns(task.id);
  return runs.length > 0 ? <ActiveRunBadge {...props} runs={runs} /> : null;
}

// Split out so only cards with a run in flight read the catalogue for an automation's name.
function ActiveRunBadge({ task, runs, working, wordShrink }: SailBadgeProps & { runs: readonly SailActiveRun[] }) {
  const automations = useSailOverview().data?.automations ?? [];
  const queued = runs.every((run) => run.status === "queued");
  const doing = activitiesText(sailActivities(runs, [task], automations)) + (queued ? " (queued)" : "");
  return (
    <span className="flex min-w-5" style={{ flexShrink: wordShrink ?? 0 }} title={`Sail: ${doing}`}>
      <span aria-hidden className="flex min-w-0">
        <SailTile state={working ? "working" : queued ? "queued" : "away"} wordGoes={wordShrink !== undefined} />
      </span>
      <span className="sr-only">Sail: {doing}</span>
    </span>
  );
}
