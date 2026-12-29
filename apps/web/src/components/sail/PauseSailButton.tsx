import { PauseIcon, PlayIcon } from "lucide-react";
import { Button } from "~/components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { usePauseSail } from "./usePauseSail";

/**
 * Pause Sail in the board header: stops every new Sail run (runs already going finish). While paused it turns
 * into a labelled Resume, so it can't be forgotten; a narrow bar keeps the icon alone, in the same colour. Hidden while
 * there are no automations to pause.
 */
export function PauseSailButton() {
  const { shown, paused, delivery, toggle } = usePauseSail();
  if (!shown) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          paused ? (
            <Button
              variant="outline"
              size="xs"
              className="border-warning/50 bg-warning/8 text-warning-foreground"
              onClick={toggle}
            />
          ) : (
            <Button variant="ghost-muted" size="icon-sm" aria-label="Pause Sail" onClick={toggle} />
          )
        }
      >
        {paused ? (
          <>
            <PlayIcon />
            <span className="@max-[35rem]/topbar:sr-only">Sail paused · Resume</span>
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
