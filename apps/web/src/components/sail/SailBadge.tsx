import type { SailActiveRun } from "@repo/contracts";
import { Badge } from "~/components/ui/badge";
import { Spinner } from "~/components/ui/spinner";
import { useSailOverview, useTaskActiveRun } from "~/state/queries";
import { automationTitle } from "./sail.logic";

/** On a card while a Sail run is working on the task. */
export function SailBadge({ taskId }: { taskId: string }) {
  const run = useTaskActiveRun(taskId);
  return run ? <ActiveRunBadge run={run} /> : null;
}

// Split out so only cards with a run in flight read the catalogue for the title.
function ActiveRunBadge({ run }: { run: SailActiveRun }) {
  const automations = useSailOverview().data?.automations ?? [];
  const title = automationTitle(automations, run.automation);
  return (
    <Badge variant="info" size="sm" title={`Sail ${run.status === "queued" ? "queued" : "is running"}: ${title}`}>
      <Spinner size="xs" aria-hidden role="presentation" />
      Sail
    </Badge>
  );
}
