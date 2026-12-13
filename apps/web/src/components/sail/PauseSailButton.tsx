import { PauseIcon, PlayIcon } from "lucide-react";
import { Button } from "~/components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useSailMachines } from "~/state/sailFleet";
import { useSetSailPaused } from "~/state/mutations";
import { useSailOverview, useSailStatus } from "~/state/queries";
import { pauseDeliveryText } from "./fleet.logic";

/**
 * Pause Sail in the board header: stops every new Sail run (runs already going finish). While paused it turns
 * into a labelled Resume, so it can't be forgotten. Hidden while there are no automations to pause.
 */
export function PauseSailButton() {
  const overview = useSailOverview();
  const paused = useSailStatus()?.paused ?? false;
  const { mutate, isPending } = useSetSailPaused();
  // Only read while paused: then it says which connected machines haven't got Pause Sail yet.
  const machines = useSailMachines(paused).data ?? [];
  const delivery = paused ? pauseDeliveryText(machines, paused) : null;
  if (!paused && (!overview.data || overview.data.automations.length === 0)) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          paused ? (
            <Button
              variant="outline"
              size="xs"
              className="border-warning/50 bg-warning/8 text-warning-foreground"
              disabled={isPending}
              onClick={() => mutate(false)}
            />
          ) : (
            <Button
              variant="ghost-muted"
              size="icon-sm"
              aria-label="Pause Sail"
              disabled={isPending}
              onClick={() => mutate(true)}
            />
          )
        }
      >
        {paused ? (
          <>
            <PlayIcon />
            Sail paused · Resume
            {delivery ? <span aria-hidden className="size-1.5 rounded-full bg-warning" /> : null}
          </>
        ) : (
          <PauseIcon />
        )}
      </TooltipTrigger>
      <TooltipPopup>
        {paused
          ? ["Let Sail start runs again", delivery].filter(Boolean).join(". ")
          : "Pause Sail: no new runs start; runs going finish"}
      </TooltipPopup>
    </Tooltip>
  );
}
