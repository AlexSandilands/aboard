import { SERIES_COLORS } from "./chartParts";
import { formatWholeDollars } from "./stats.logic";

/**
 * A cost in a table cell: a bar the cell's full width, scaled to the column's largest cost, then the figure in a slot
 * of its own, right-aligned. The slot is fixed, so every row's bar starts at the same x and is measured on the same
 * track whatever the figure's length. Below 35rem of the nearest `@container` the bar goes and the figure stays. Whole
 * dollars on every row, so the figures line up too. Shared by the stats tables that compare costs.
 */
export function CostBarCell({
  value,
  max,
  color = SERIES_COLORS.success,
}: {
  value: number;
  /** The column's largest cost, which fills the track. */
  max: number;
  color?: string;
}) {
  const share = max > 0 ? Math.min(value / max, 1) : 0;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_4rem] items-center gap-2.5 @max-[35rem]:grid-cols-1">
      <span aria-hidden className="block h-2 overflow-hidden rounded-sm bg-muted/40 @max-[35rem]:hidden">
        <span
          className="block h-full rounded-sm"
          // A cost above nothing still shows as a sliver beside a far larger one.
          style={{ width: value > 0 ? `${Math.max(share * 100, 1.5)}%` : 0, background: color }}
        />
      </span>
      <span className="text-end tabular-nums">{formatWholeDollars(value)}</span>
    </div>
  );
}
