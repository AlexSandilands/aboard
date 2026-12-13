import { taskLabel } from "@repo/contracts";
import type { TaskSummary } from "@repo/contracts";
import { EpicDeliveryControl } from "~/components/task/EpicDelivery";
import { cn } from "~/lib/utils";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useSailEpicScope, useSailOverview, useSailStatus } from "~/state/queries";
import { activitiesText } from "./activity.logic";
import { epicActiveRuns, epicPillState, hasEpicAutomations, pillTooltip } from "./sail.logic";
import { PILL_CLASS_NAME, PillIcon, SAIL_POPOVER_COLLISIONS } from "./SailPill";
import { ScopeCard } from "./ScopeRow";
import { ScopePopover } from "./ScopePopover";
import { useSailActivities } from "./useSailActivities";

/**
 * The Sail button on an epic's band and in its panel: the lane pill's three states and its sweep while a run
 * on one of the epic's tasks is going, as a small circle. Opens the epic's switches, whose Inherit follows the
 * project. Nothing shows while the catalogue has no automation an epic can switch, nor for an archived epic (it no longer counts as a scope).
 */
export function SailEpicButton({
  epic,
  className,
}: {
  epic: Pick<
    TaskSummary,
    "id" | "number" | "title" | "kind" | "projectId" | "archivedAt" | "delivery" | "integrationBranch" | "resolution"
  >;
  className?: string;
}) {
  const overview = useSailOverview();
  const status = useSailStatus();
  const scope = useSailEpicScope(epic.projectId, epic.id);
  const { activities } = useSailActivities(epicActiveRuns(status, epic.id));
  if (!overview.data || !hasEpicAutomations(overview.data.automations) || epic.archivedAt !== null) return null;

  const state = epicPillState(status, epic.id, scope.data);
  const tooltip = pillTooltip(state, activitiesText(activities), "epic");
  return (
    <Popover>
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              data-sail-state={state}
              aria-label={`Sail for epic ${taskLabel(epic)}: ${tooltip}`}
              className={cn(
                "sail-pill inline-flex size-5.5 shrink-0 cursor-pointer items-center justify-center rounded-full border outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                PILL_CLASS_NAME[state],
                className,
              )}
            />
          }
        >
          <PillIcon state={state} />
        </TooltipTrigger>
        <TooltipPopup>{tooltip}</TooltipPopup>
      </Tooltip>
      <PopoverPopup align="end" width="lg" padding="compact" collisionAvoidance={SAIL_POPOVER_COLLISIONS}>
        <ScopePopover title={`epic ${taskLabel(epic)}`} scope={{ kind: "epic", id: epic.id }} error={scope.error}>
          {/* Integration delivery is what lets Sail carry an epic unattended, so it is chosen here too. */}
          <ScopeCard className="py-2">
            <EpicDeliveryControl epic={epic} />
          </ScopeCard>
        </ScopePopover>
      </PopoverPopup>
    </Popover>
  );
}
