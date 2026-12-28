import { cn } from "~/lib/utils";
import { SUGGESTED_HUES, labelStyle } from "./labels.logic";

/** The suggested colours to pick from, for a label, a board or a machine. `hue` can be one that isn't among them, or null for none. */
export function HueSwatches({
  hue,
  onPick,
  disabled = false,
}: {
  hue: number | null;
  onPick: (hue: number) => void;
  disabled?: boolean;
}) {
  return (
    <div className="grid grid-cols-6 gap-1.5" role="group" aria-label="Suggested colours">
      {SUGGESTED_HUES.map((h) => (
        <button
          key={h}
          type="button"
          aria-label={`Hue ${h}°`}
          aria-pressed={hue === h}
          disabled={disabled}
          style={labelStyle(h)}
          className={cn(
            "h-6 cursor-pointer rounded-md bg-(--label) outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-50",
            hue === h && "ring-2 ring-foreground/70 ring-offset-1 ring-offset-popover",
          )}
          onClick={() => onPick(h)}
        />
      ))}
    </div>
  );
}
