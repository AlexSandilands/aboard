import { cn } from "~/lib/utils";
import { SUGGESTED_HUES, labelStyle } from "./labels.logic";

/** The suggested colours to pick from, for a label or a board. `hue` can be one that isn't among them. */
export function HueSwatches({ hue, onPick }: { hue: number; onPick: (hue: number) => void }) {
  return (
    <div className="grid grid-cols-6 gap-1.5" role="group" aria-label="Suggested colours">
      {SUGGESTED_HUES.map((h) => (
        <button
          key={h}
          type="button"
          aria-label={`Hue ${h}°`}
          aria-pressed={hue === h}
          style={labelStyle(h)}
          className={cn(
            "h-6 cursor-pointer rounded-md bg-(--label) outline-none focus-visible:ring-2 focus-visible:ring-ring",
            hue === h && "ring-2 ring-foreground/70 ring-offset-1 ring-offset-popover",
          )}
          onClick={() => onPick(h)}
        />
      ))}
    </div>
  );
}
