import type { SailAutomation } from "@repo/contracts";
import { LoaderCircleIcon, PlayIcon } from "lucide-react";
import { Button } from "~/components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useNow } from "~/hooks/useNow";
import { cn } from "~/lib/utils";
import { useRunOrchestrateNow } from "~/state/mutations";
import { useCantManage, useOrchestrateState } from "~/state/queries";
import { lastRunText, orchestrateLine } from "./orchestrate.logic";
import { RunHistoryLink } from "./RunHistoryLink";
import { ScopeCard } from "./ScopeRow";
import { WhereRow } from "./WhereRow";

/**
 * Orchestrate's card at the top of a project's Sail popover: its row, then one line with the next check (or why
 * there won't be one) beside History and ▶ Run now. The latest run is that line's tooltip; the pill's countdown
 * switch is in Settings.
 */
export function OrchestrateSection({
  automation,
  title,
  projectId,
}: {
  automation: SailAutomation;
  title: string;
  projectId: string;
}) {
  const state = useOrchestrateState(projectId);
  const run = useRunOrchestrateNow(projectId);
  const cantManage = useCantManage();
  const now = useNow(1_000);
  const line = state.data ? orchestrateLine(state.data, now) : null;
  const going = line?.kind === "running" || line?.kind === "requested" || run.isPending;
  return (
    <ScopeCard>
      <WhereRow automation={automation} scope={{ kind: "project", id: projectId }} title={title} />
      <div className="flex items-center gap-2 py-1.5">
        {state.data && line ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <p
                  aria-live="polite"
                  className={cn(
                    "min-w-0 flex-1 text-2xs",
                    // Why nothing runs has to be readable to the end; the buttons leave it half the width.
                    line.kind === "held" ? "text-pretty wrap-break-word" : "truncate",
                    line.kind === "countdown" ? "text-foreground tabular-nums" : "text-muted-foreground",
                    line.kind === "running" && "text-info-foreground",
                  )}
                />
              }
            >
              {line.text}
            </TooltipTrigger>
            <TooltipPopup side="top">{lastRunText(state.data.lastRun)}</TooltipPopup>
          </Tooltip>
        ) : state.error ? (
          <p className="min-w-0 flex-1 truncate text-2xs text-destructive-foreground">{state.error.message}</p>
        ) : (
          <span className="flex-1" />
        )}
        <RunHistoryLink automation={automation.key} project={projectId} fromSettings={false} label="History" />
        {state.data?.enabled ? (
          <Button
            size="compact"
            variant="outline"
            disabled={cantManage || going || state.data.hold === "machine"}
            aria-label={`Run ${automation.title} in ${title} now`}
            onClick={() => run.mutate()}
          >
            {going ? <LoaderCircleIcon className="animate-spin" /> : <PlayIcon />}
            {line?.kind === "running" ? "Running…" : "Run now"}
          </Button>
        ) : null}
      </div>
    </ScopeCard>
  );
}
