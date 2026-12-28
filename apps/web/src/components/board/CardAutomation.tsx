import { CHECK_CHOICES, checkChoice, isUnapproved, taskLabel, type TaskSummary } from "@repo/contracts";
import type { ReactNode } from "react";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { gateNotice } from "~/components/sail/gate.logic";
import { SailLitIcon, SailUnlitIcon } from "~/components/sail/SailIcon";
import { automationUpdate, type AutomationChange } from "~/components/task/automation.logic";
import { CHECK_WITH_ME, CheckWithMeSelect } from "~/components/task/CheckWithMe";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { Switch } from "~/components/ui/switch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { useUpdateTask } from "~/state/mutations";
import { cardAutomation, cardAutomationText, type CardAutomationState } from "./cardAutomation.logic";
import { chipClassName, linkHandlers } from "./CardLinks";

/** The spaceship, with its booster fire lit when the task merges by itself. */
export function AutomationIcon({ state }: { state: CardAutomationState }) {
  const Icon = state.merges ? SailLitIcon : SailUnlitIcon;
  return <Icon aria-hidden className="size-3.5 shrink-0" />;
}

/** Fades the drawing as a whole: a see-through colour would show where its lines cross. */
const FAINT = "[&>svg]:opacity-60 hover:[&>svg]:opacity-100 data-popup-open:[&>svg]:opacity-100";

/** In colour when both are on, faint while nothing starts it, and with neither only there on a card you point at. */
export function automationTone({ starts, merges }: CardAutomationState): string {
  if (starts) return merges ? "text-primary hover:text-primary [--sail-fire:var(--color-orange-500)]" : "";
  if (merges) return FAINT;
  return cn(
    FAINT,
    "opacity-0 group-hover/card:opacity-100 group-focus-visible/card:opacity-100 focus-visible:opacity-100 data-popup-open:opacity-100",
    "[@media(hover:none)]:opacity-100",
  );
}

/** Whether Sail starts the task and whether it merges by itself, in one icon; a click changes both. */
export function CardAutomation({ task }: { task: TaskSummary }) {
  const state = cardAutomation(task);
  const text = cardAutomationText(task);
  return (
    <EditingControls>
      <Popover>
        <Tooltip>
          <TooltipTrigger
            render={
              <PopoverTrigger
                render={
                  <button
                    type="button"
                    aria-label={`${taskLabel(task)}: ${text}`}
                    className={cn(chipClassName, "data-popup-open:bg-accent", automationTone(state))}
                    {...linkHandlers}
                  />
                }
              />
            }
          >
            <AutomationIcon state={state} />
          </TooltipTrigger>
          <TooltipPopup>{text}</TooltipPopup>
        </Tooltip>
        {/* A right-click or long press in it isn't one on the card, whose menu would open. */}
        <PopoverPopup
          align="end"
          width="sm"
          padding="compact"
          aria-label={`Sail and merging for ${taskLabel(task)}`}
          {...linkHandlers}
          onContextMenu={linkHandlers.onClick}
          onTouchStart={linkHandlers.onClick}
        >
          {/* Its own: the fieldset around the icon doesn't reach a popup. */}
          <EditingControls>
            <AutomationSettings task={task} />
          </EditingControls>
        </PopoverPopup>
      </Popover>
    </EditingControls>
  );
}

/** Why nothing starts it though Sail is on. The task panel says who added or changed it. */
const APPROVE_HERE = "It waits for your approval. Turn this off and on again to approve the task as it is now.";

/** The two settings, named as in the task panel's Sail section (SailFlags). Mounted while the popover is open. */
function AutomationSettings({ task }: { task: TaskSummary }) {
  const { mutate: updateTask } = useUpdateTask();
  // The board's auto-review setting only matters to a change of that.
  const change = (next: AutomationChange) => updateTask({ id: task.id, ...automationUpdate(next, false, task) });
  const gate = task.sail === true && isUnapproved(task) ? gateNotice(task) : null;
  return (
    <div className="flex flex-col gap-2">
      <Setting name="Sail may start it" hint={gate && (gate.needed ? APPROVE_HERE : gate.go)}>
        <Switch
          size="sm"
          checked={task.sail === true}
          aria-label="Sail may start it"
          onCheckedChange={(on) => change({ setting: "may", flag: "start", on })}
        />
      </Setting>
      <Setting name={CHECK_WITH_ME} hint={CHECK_CHOICES[checkChoice(task)].hint}>
        <CheckWithMeSelect task={task} onChange={(choice) => change({ setting: "check", choice })} />
      </Setting>
    </div>
  );
}

function Setting({ name, hint, children }: { name: string; hint: string | null; children: ReactNode }) {
  return (
    <div role="group" aria-label={name}>
      <div className="flex min-h-7 items-center justify-between gap-3 text-sm">
        <span>{name}</span>
        {children}
      </div>
      {hint ? <p className="text-xs leading-4 text-muted-foreground">{hint}</p> : null}
    </div>
  );
}
