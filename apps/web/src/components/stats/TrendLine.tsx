import type { StatsBucket } from "@repo/contracts";
import {
  CHART,
  ChartFrame,
  ChartTable,
  ChartTooltip,
  Legend,
  PLOT_HEIGHT,
  PLOT_WIDTH,
  XAxis,
  YAxis,
  useChartCursor,
  useBucketTitle,
  useSeriesToggle,
  yFor,
  yForLog,
  type ChartSeries,
} from "./chartParts";
import { formatLogDurationTick, niceDurationScale, niceLogDurationScale, niceScale } from "./stats.logic";

/** The path of one series: a line per run of buckets that have a value, so a quiet bucket is a gap and not a drop to zero. */
function linePath(
  values: ReadonlyArray<number | null>,
  xs: ReadonlyArray<number>,
  y: (value: number) => number,
): string {
  let d = "";
  let drawing = false;
  values.forEach((value, i) => {
    if (value === null) {
      drawing = false;
      return;
    }
    d += `${drawing ? "L" : "M"}${xs[i]!.toFixed(1)},${y(value).toFixed(1)} `;
    drawing = true;
  });
  return d.trim();
}

const DOT = 3.5;

/** A series as a line. Buckets with no value (`null`) break the line. */
export function TrendLine({
  buckets,
  series: allSeries,
  format,
  label,
  durations = false,
}: {
  buckets: ReadonlyArray<StatsBucket>;
  series: ReadonlyArray<ChartSeries>;
  format: (value: number | null) => string;
  label: string;
  /** Values are milliseconds, so the axis ticks fall on minutes, hours and days, and the card's Log switch applies. */
  durations?: boolean;
}) {
  const cursor = useChartCursor(buckets.length);
  const bucketTitle = useBucketTitle();
  const toggle = useSeriesToggle(allSeries);
  // Only the series that are on are drawn, scaled for, listed in the tooltip and read out.
  const series = toggle.visible;
  const n = buckets.length;
  const present = series.flatMap((s) => s.values.filter((v): v is number => v !== null));
  const highest = Math.max(0, ...present);
  let ticks: number[];
  let y: (value: number) => number;
  let tickLabel = (value: number) => format(value);
  if (durations && toggle.scale === "log") {
    const positive = present.filter((v) => v > 0);
    const log = niceLogDurationScale(Math.min(...positive), Math.max(...positive));
    ticks = log.ticks;
    y = (value) => yForLog(value, log.min, log.max);
    tickLabel = formatLogDurationTick;
  } else {
    const linear = durations ? niceDurationScale(highest) : niceScale(highest);
    ticks = linear.ticks;
    y = (value) => yFor(value, linear.max);
  }
  const step = n > 0 ? PLOT_WIDTH / n : PLOT_WIDTH;
  const xs = buckets.map((_, i) => CHART.left + step * i + step / 2);
  // A year of weeks would be a bead string; dots then only mark buckets that stand alone (no neighbour to join) and the hovered one.
  const dotsAlways = n <= 13;
  const active = cursor.active !== null ? buckets[cursor.active] : undefined;

  return (
    <ChartFrame
      label={label}
      legend={<Legend series={toggle.drawn} hidden={toggle.hidden} onToggle={toggle.toggle} />}
      cursor={cursor}
      tooltip={
        cursor.active !== null && active ? (
          <ChartTooltip
            x={xs[cursor.active]!}
            title={bucketTitle(active, cursor.active, n)}
            rows={series.map((s) => ({
              key: s.key,
              label: s.label,
              color: s.color,
              value: format(s.values[cursor.active!] ?? null),
            }))}
          />
        ) : null
      }
      table={<ChartTable caption={label} buckets={buckets} series={series} format={format} />}
    >
      <YAxis ticks={ticks} y={y} format={tickLabel} />
      {cursor.active !== null ? (
        <line
          x1={xs[cursor.active]}
          x2={xs[cursor.active]}
          y1={CHART.top}
          y2={CHART.top + PLOT_HEIGHT}
          stroke="var(--color-border)"
        />
      ) : null}
      {series.map((s) => (
        <g key={s.key}>
          <path
            d={linePath(s.values, xs, y)}
            fill="none"
            stroke={s.color}
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
          {s.values.map((value, i) => {
            if (value === null) return null;
            const alone = s.values[i - 1] == null && s.values[i + 1] == null;
            const hovered = cursor.active === i;
            if (!dotsAlways && !alone && !hovered) return null;
            return (
              <circle
                key={buckets[i]!.start}
                cx={xs[i]}
                cy={y(value)}
                r={hovered ? DOT + 1.5 : DOT}
                fill={s.color}
                // A surface ring keeps dots legible where lines cross.
                stroke="var(--color-card)"
                strokeWidth={2}
              />
            );
          })}
        </g>
      ))}
      {buckets.map((bucket, i) => (
        <rect
          key={bucket.start}
          x={CHART.left + step * i}
          y={CHART.top}
          width={step}
          height={PLOT_HEIGHT}
          fill="transparent"
          onPointerEnter={() => cursor.setActive(i)}
          onPointerMove={() => cursor.setActive(i)}
        />
      ))}
      <XAxis buckets={buckets} centers={xs} />
    </ChartFrame>
  );
}
