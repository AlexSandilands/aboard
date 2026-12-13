import type { SailActiveRun } from "@repo/contracts";
import { CircleDashedIcon } from "lucide-react";
import { useOpenTask } from "~/components/board/boardNavigation";
import { PopoverClose } from "~/components/ui/popover";
import { ScrollArea } from "~/components/ui/scroll-area";
import { Spinner } from "~/components/ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useNow } from "~/hooks/useNow";
import { activityRows, runElapsed, type ActivityRow } from "./activity.logic";
import { ScopeCard, ScopeSectionLabel } from "./ScopeRow";
import { useSailActivities } from "./useSailActivities";

/** What a row of the list shows; `elapsed` is "3:20" or "queued". */
export function ActivityRowContent({
  row,
  elapsed,
}: {
  row: Pick<ActivityRow, "text" | "detail"> & { run: Pick<SailActiveRun, "status"> };
  elapsed: string;
}) {
  return (
    <>
      {row.run.status === "queued" ? (
        <CircleDashedIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      ) : (
        <Spinner size="sm" aria-hidden role="presentation" className="shrink-0 text-primary" />
      )}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-xs font-medium">{row.text}</span>
        <span className="truncate text-2xs text-muted-foreground">{row.detail}</span>
      </span>
      <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">{elapsed}</span>
    </>
  );
}

export const ACTIVITY_ROW_CLASS_NAME = "flex min-h-9 w-full items-center gap-2 py-1 text-left";

/**
 * The Sail popover's list of the runs in flight at its project or epic, one row each: what it does, for which task
 * and how long it has been going. A row's tooltip is the run's own summary, and clicking it opens its task.
 */
export function WorkingOnNow({ runs }: { runs: readonly SailActiveRun[] }) {
  const { activities, tasks, automations } = useSailActivities(runs);
  const openTask = useOpenTask();
  const now = useNow(1_000);
  return (
    <>
      <ScopeSectionLabel>Working on now</ScopeSectionLabel>
      <ScrollArea scrollFade className="max-h-48">
        <ScopeCard>
          {activityRows(activities, tasks, automations).map((row) => {
            const { id, taskId, summary } = row.run;
            return (
              <Tooltip key={id}>
                <TooltipTrigger
                  render={
                    taskId ? (
                      <PopoverClose
                        className={`${ACTIVITY_ROW_CLASS_NAME} cursor-pointer rounded-sm outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring`}
                        onClick={() => void openTask(taskId)}
                      />
                    ) : (
                      <div className={ACTIVITY_ROW_CLASS_NAME} />
                    )
                  }
                >
                  <ActivityRowContent row={row} elapsed={runElapsed(row.run, now)} />
                </TooltipTrigger>
                <TooltipPopup side="top">{summary}</TooltipPopup>
              </Tooltip>
            );
          })}
        </ScopeCard>
      </ScrollArea>
    </>
  );
}
