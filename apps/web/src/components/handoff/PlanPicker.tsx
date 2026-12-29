import type { PlanDepth } from "@repo/contracts";
import { LightbulbIcon } from "lucide-react";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "~/components/ui/menu";
import { usePlanDepth } from "~/state/ui";
import { isPlanning, PLAN_CHOICES, rememberedPlanDepth, type PlanChoice } from "./planChoice.logic";
import { Chevron, ComposerControl } from "./T3LaunchPickers";

/** The kind of planning last used on this device, read once: a dialog keeps its own choice while it is open. */
export const lastPlanDepth = (): PlanDepth => rememberedPlanDepth(usePlanDepth.getState().last);

/** The composer's planning menu: whether the agent plans before any code is written, and how. */
export function PlanPicker({ value, onChange }: { value: PlanChoice; onChange: (choice: PlanChoice) => void }) {
  const current = PLAN_CHOICES.find((c) => c.value === value)!;
  const pick = (next: PlanChoice) => {
    if (next !== "off") usePlanDepth.getState().remember(next);
    onChange(next);
  };
  return (
    <Menu>
      <MenuTrigger
        render={
          <ComposerControl
            aria-label={`Planning: ${current.label}`}
            title={current.hint}
            className={isPlanning(value) ? "bg-accent text-accent-foreground" : undefined}
          />
        }
      >
        <LightbulbIcon />
        <span>{isPlanning(value) ? current.label : "Planning off"}</span>
        <Chevron />
      </MenuTrigger>
      <MenuPopup align="start">
        <MenuRadioGroup value={value} onValueChange={(next: PlanChoice) => pick(next)}>
          {PLAN_CHOICES.map((choice) => (
            <MenuRadioItem key={choice.value} value={choice.value} closeOnClick className="py-1.5">
              <span className="block">{choice.label}</span>
              <span className="block text-xs text-muted-foreground">{choice.hint}</span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}
