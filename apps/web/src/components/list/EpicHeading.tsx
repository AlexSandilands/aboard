import { taskLabel, type TaskSummary } from "@repo/contracts";
import { GroupIcon, XIcon } from "lucide-react";
import { useBoardContext } from "~/components/board/BoardContext";
import { useEpicFilter, useSetEpicFilter } from "~/components/board/boardNavigation";
import { EpicRollupBar } from "~/components/board/EpicRollupBar";
import { Button } from "~/components/ui/button";
import { useBoardTask } from "~/state/queries";
import { epicSummary } from "./list.logic";

/** The epic the list is narrowed to: how far it is, a way to open it, and a way back to every task. */
export function EpicHeading() {
  const epic = useBoardTask(useEpicFilter());
  return epic?.kind === "epic" ? <Heading epic={epic} /> : null;
}

function Heading({ epic }: { epic: TaskSummary }) {
  const { openTask } = useBoardContext();
  const setEpicFilter = useSetEpicFilter();
  return (
    <div className="flex shrink-0 flex-col gap-2 border-b border-border/65 ps-(--workspace-gutter-start) pe-(--workspace-gutter-end) pt-1 pb-3 max-md:px-4">
      <div className="flex min-w-0 items-center gap-2">
        <GroupIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <h2 className="flex min-w-0 flex-1">
          <button
            type="button"
            onClick={(event) => openTask(epic.id, event)}
            className="flex min-w-0 cursor-pointer items-baseline gap-2 rounded-md py-1 text-start outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="shrink-0 text-sm text-muted-foreground tabular-nums">{taskLabel(epic)}</span>
            <span className="min-w-0 truncate text-sm font-semibold max-md:text-base">{epic.title}</span>
          </button>
        </h2>
        <Button
          variant="ghost-muted"
          size="icon-sm"
          aria-label="Back to all tasks"
          title="Back to all tasks"
          onClick={() => void setEpicFilter(null)}
        >
          <XIcon />
        </Button>
      </div>
      {epic.rollup ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <EpicRollupBar rollup={epic.rollup} className="w-full max-w-80" />
          <span className="text-xs text-muted-foreground tabular-nums">{epicSummary(epic.rollup)}</span>
        </div>
      ) : null}
    </div>
  );
}
