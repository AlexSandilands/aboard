import { SailMode } from "@repo/contracts";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { cn } from "~/lib/utils";
import { SAIL_MODES } from "./sail.logic";

/** Inherit / Off / Preview / On for one automation at one scope. Clicking the chosen one again changes nothing. */
export function ModeSwitch({
  value,
  onChange,
  label,
  modes = SAIL_MODES,
  disabled,
  blocked,
}: {
  value: SailMode;
  onChange: (mode: SailMode) => void;
  label: string;
  /** The choices to offer; the board has no Inherit. */
  modes?: ReadonlyArray<{ value: SailMode; label: string }>;
  disabled?: boolean;
  /** Why it can't be on (an empty required tool slot); Preview and On are disabled, and the others still work. */
  blocked?: string | null;
}) {
  return (
    <ToggleGroup
      aria-label={label}
      disabled={disabled}
      value={[value]}
      onValueChange={(next) => {
        const mode = SailMode.safeParse(next[0]);
        if (mode.success) onChange(mode.data);
      }}
    >
      {modes.map((mode) => {
        const turnsOn = mode.value === "on" || mode.value === "preview";
        return (
          // On is the one state that does something, so it wears the app's blue (as the "Auto-merge on" badge does);
          // Preview, which only records, the amber of the Preview badge. In light the tint lies on the card's colour, as the
          // switch's own track is too dark under it for the text.
          <Toggle
            key={mode.value}
            value={mode.value}
            disabled={turnsOn && Boolean(blocked)}
            title={turnsOn && blocked ? blocked : undefined}
            className={cn(
              mode.value === "on" &&
                "data-pressed:bg-info/16 data-pressed:text-info-foreground light:data-pressed:bg-[color-mix(in_srgb,var(--info)_16%,var(--card))] dark:data-pressed:bg-info/24",
              mode.value === "preview" &&
                "data-pressed:bg-warning/16 data-pressed:text-warning-foreground light:data-pressed:bg-[color-mix(in_srgb,var(--warning)_16%,var(--card))] dark:data-pressed:bg-warning/24",
            )}
          >
            {mode.label}
          </Toggle>
        );
      })}
    </ToggleGroup>
  );
}
