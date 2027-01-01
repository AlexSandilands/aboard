import { storageKey, type ModelComparisonGroup, type StatsModelComparison } from "@repo/contracts";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { Fragment, useState } from "react";
import { InfoHover } from "~/components/shared/InfoHover";
import { Badge } from "~/components/ui/badge";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { cn } from "~/lib/utils";
import { SERIES_COLORS } from "./chartParts";
import {
  BAR_PHASES,
  FEW_TASKS,
  formatModelMetric,
  groupKey,
  isFew,
  meanCost,
  MODEL_METRICS,
  modelLabel,
  parseModelsPrefs,
  phaseShares,
  planLabel,
  tierBands,
  tierGroupsPhrase,
  type ModelGrouping,
  type ModelMetric,
  type ModelsPrefs,
} from "./models.logic";
import { formatStatsValue } from "./stats.logic";

const PHASE_STYLE = {
  plan: { label: "Planning", color: SERIES_COLORS.muted },
  build: { label: "Build", color: SERIES_COLORS.primary },
  review: { label: "Review", color: SERIES_COLORS.warning },
  fixes: { label: "Fixes", color: SERIES_COLORS.success },
} as const;

const PREFS_KEY = storageKey("stats-models");

function readPrefs(): ModelsPrefs {
  try {
    return parseModelsPrefs(localStorage.getItem(PREFS_KEY));
  } catch {
    // Storage blocked: start on the defaults.
    return parseModelsPrefs(null);
  }
}

/** The grouping and picked metric, remembered in this browser. */
function useModelsPrefs() {
  const [prefs, setPrefs] = useState(readPrefs);
  const update = (patch: Partial<ModelsPrefs>) =>
    setPrefs((current) => {
      const next = { ...current, ...patch };
      try {
        localStorage.setItem(PREFS_KEY, JSON.stringify(next));
      } catch {
        // Not remembered this time; the choice holds until the page closes.
      }
      return next;
    });
  return [prefs, update] as const;
}

const usd = (value: number | null) => formatStatsValue(value, "usd");

const COLUMNS = 4;

/**
 * The model comparison as a table to glance at: a band per suggested tier, a row per build model (or plan → build
 * pair) with its tasks, cost per task split by phase, and one metric picked in the column's header. A row opens to
 * every metric and the cost of each phase with the models in it. Fixed columns, so it narrows rather than scrolling;
 * below 35rem of the card the phase bar goes and the figure stays.
 */
export function ModelsTable({ models }: { models: StatsModelComparison }) {
  const [prefs, setPrefs] = useModelsPrefs();
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const bands = tierBands(models, prefs.grouping);
  const metric = MODEL_METRICS.find((m) => m.key === prefs.metric)!;
  const toggle = (key: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  return (
    <div className="@container space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          <h3 className="text-sm font-medium">Models compared</h3>
          <InfoHover label="More about Models compared">
            A task falls under the model of its build: the model its Start planned run used, or the session or thread
            that worked on it while it was In Progress. Sessions linked while it was in Backlog or Planned count as
            planning (unless they were labelled as implementing it), in Review as review; Review PRs and the board
            reviewer are review, Fix PRs is fixes. Cost is the whole task, every phase, as an API-equivalent estimate:
            the figure is the median per task, the bar splits the mean by phase. Groups under {FEW_TASKS} tasks are
            greyed out.
          </InfoHover>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-xs text-muted-foreground" id="stats-models-grouping">
            Group by
          </span>
          <ToggleGroup
            aria-labelledby="stats-models-grouping"
            value={[prefs.grouping]}
            onValueChange={(next) => {
              const grouping = next[0] as ModelGrouping | undefined;
              if (grouping === "build" || grouping === "pair") {
                setPrefs({ grouping });
                setOpen(new Set());
              }
            }}
          >
            <Toggle value="build">Build model</Toggle>
            <Toggle value="pair">Plan → build</Toggle>
          </ToggleGroup>
        </div>
      </div>
      {bands.length === 0 ? (
        <p className="text-xs text-muted-foreground">No finished tasks in this period to compare.</p>
      ) : (
        <>
          <PhaseKey />
          <table className="w-full table-fixed text-xs">
            <colgroup>
              <col />
              <col className="w-14 @max-[35rem]:w-8" />
              <col className="w-48 @max-[35rem]:w-12" />
              <col className="w-52 @max-[35rem]:w-18" />
            </colgroup>
            <thead className="text-muted-foreground">
              <tr className="align-bottom">
                {/* Lines up with the names, which sit after the chevron. */}
                <th scope="col" className="py-1 ps-6 pe-2 text-start font-normal">
                  {prefs.grouping === "pair" ? "Planned → built with" : "Built with"}
                </th>
                <th scope="col" className="py-1 ps-2 text-end font-normal">
                  Tasks
                </th>
                <th scope="col" className="py-1 ps-3 text-end font-normal @max-[35rem]:ps-2">
                  <span className="@max-[35rem]:hidden">Cost per task</span>
                  <abbr title="Cost per task" className="hidden no-underline @max-[35rem]:inline">
                    Cost
                  </abbr>
                </th>
                <th scope="col" className="py-0.5 ps-3 text-end font-normal @max-[35rem]:ps-2">
                  <MetricPicker value={prefs.metric} onChange={(next) => setPrefs({ metric: next })} />
                </th>
              </tr>
            </thead>
            <tbody>
              {bands.map((band) => (
                <Fragment key={band.tier ?? "none"}>
                  <tr>
                    <th
                      scope="colgroup"
                      colSpan={COLUMNS}
                      className="bg-muted/40 px-2 py-1.5 text-start text-[0.6875rem] font-semibold tracking-wide text-muted-foreground uppercase"
                    >
                      {band.label}
                    </th>
                  </tr>
                  {band.groups.map((group) => {
                    const key = groupKey(group);
                    return (
                      <GroupRows
                        key={key}
                        id={`stats-models-${key}`}
                        group={group}
                        pair={prefs.grouping === "pair"}
                        metric={prefs.metric}
                        open={open.has(key)}
                        onToggle={() => toggle(key)}
                      />
                    );
                  })}
                  {band.mostlyFew ? (
                    <tr>
                      <td colSpan={COLUMNS} className="px-2 pt-1.5 pb-2 text-muted-foreground">
                        Most {tierGroupsPhrase(band.tier)} have fewer than {FEW_TASKS} tasks. A longer period gives more
                        to compare.
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              ))}
            </tbody>
          </table>
          <p className="sr-only">The last column shows {metric.label}; open a row for every metric.</p>
        </>
      )}
      {models.skipped > 0 ? (
        <p className="text-xs text-muted-foreground">
          {models.skipped} finished {models.skipped === 1 ? "task isn't" : "tasks aren't"} compared: nothing recorded
          building {models.skipped === 1 ? "it" : "them"}.
        </p>
      ) : null}
    </div>
  );
}

function PhaseKey() {
  return (
    <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1 text-xs text-muted-foreground">
      <span>Cost by phase:</span>
      {BAR_PHASES.map((phase) => (
        <span key={phase} className="inline-flex items-center gap-1.5">
          <i
            aria-hidden
            className="inline-block size-2.5 rounded-sm"
            style={{ background: PHASE_STYLE[phase].color }}
          />
          {PHASE_STYLE[phase].label}
        </span>
      ))}
    </div>
  );
}

function MetricPicker({ value, onChange }: { value: ModelMetric; onChange: (metric: ModelMetric) => void }) {
  const items = MODEL_METRICS.map((m) => ({ value: m.key, label: m.label }));
  return (
    <Select
      items={items}
      value={value}
      onValueChange={(next) => {
        if (next !== null) onChange(next);
      }}
    >
      <SelectTrigger
        size="sm"
        className="ms-auto w-full min-w-0 text-xs font-normal sm:text-xs @max-[35rem]:gap-0 @max-[35rem]:px-1"
        aria-label="Metric to compare"
        icon={<ChevronDownIcon className="-me-1 size-3 opacity-50 @max-[35rem]:hidden" />}
      >
        {/* A short name on a narrow card, where the column has room for little more than the figures. */}
        <SelectValue className="truncate">
          {(key: ModelMetric) => {
            const picked = MODEL_METRICS.find((m) => m.key === key)!;
            return (
              <>
                <span className="@max-[35rem]:hidden">{picked.label}</span>
                <span className="hidden @max-[35rem]:inline">{picked.tiny}</span>
              </>
            );
          }}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

/** A group's row, and below it its breakdown while open. The row toggles on a click anywhere in it. */
function GroupRows({
  id,
  group,
  pair,
  metric,
  open,
  onToggle,
}: {
  id: string;
  group: ModelComparisonGroup;
  pair: boolean;
  metric: ModelMetric;
  open: boolean;
  onToggle: () => void;
}) {
  const few = isFew(group);
  const cell = "py-1.5 tabular-nums text-end";
  return (
    <>
      <tr
        className={cn(
          "cursor-pointer border-t border-border/40 hover:bg-muted/30",
          few && "text-muted-foreground",
          open && "bg-muted/30",
        )}
        onClick={onToggle}
      >
        <th scope="row" className="py-1.5 pe-2 text-start font-normal">
          {/* The button takes the keyboard (Enter, Space) and says whether the row is open; a click on it bubbles to the row. */}
          <button
            type="button"
            aria-expanded={open}
            aria-controls={id}
            className="flex w-full min-w-0 items-start gap-1.5 rounded-sm text-start outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "mt-px size-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
                open && "rotate-90",
              )}
            />
            <span className="min-w-0 break-words">
              {pair ? (
                <>
                  {/* Spaces around the arrow, so a narrow column wraps there rather than inside a name. */}
                  {planLabel(group)} <span className="text-muted-foreground">→</span> {modelLabel(group.buildModel)}
                </>
              ) : (
                modelLabel(group.buildModel)
              )}
              {few ? (
                <Badge variant="outline" size="sm" className="ms-1.5 align-middle font-normal text-muted-foreground">
                  few tasks
                </Badge>
              ) : null}
            </span>
          </button>
        </th>
        <td className={cn(cell, "ps-2")}>{group.tasks}</td>
        <td className={cn(cell, "ps-3 @max-[35rem]:ps-2")}>
          <PhaseCostBar group={group} few={few} />
        </td>
        <td className={cn(cell, "ps-3 @max-[35rem]:ps-2")}>{formatModelMetric(group, metric)}</td>
      </tr>
      {open ? (
        <tr id={id} className="bg-muted/30">
          <td colSpan={COLUMNS} className="px-3 pt-1 pb-3">
            <GroupDetail group={group} />
          </td>
        </tr>
      ) : null}
    </>
  );
}

/**
 * A group's cost: a bar in a fixed-width slot splitting its mean cost by phase, so every row's bar starts at the same
 * x, then its median cost per task right-aligned. Below 35rem of the card the bar goes.
 */
function PhaseCostBar({ group, few }: { group: ModelComparisonGroup; few: boolean }) {
  const shares = phaseShares(group);
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_3.5rem] items-center gap-2.5 @max-[35rem]:grid-cols-1">
      <span
        aria-hidden
        className={cn("flex h-2 overflow-hidden rounded-sm bg-muted/40 @max-[35rem]:hidden", few && "opacity-45")}
      >
        {BAR_PHASES.map((phase) => (
          <span
            key={phase}
            className="block h-full"
            style={{ width: `${shares[phase] * 100}%`, background: PHASE_STYLE[phase].color }}
          />
        ))}
      </span>
      <span>{usd(group.medianCostUsd)}</span>
    </div>
  );
}

function GroupDetail({ group }: { group: ModelComparisonGroup }) {
  const total = meanCost(group);
  const other = group.phases.other?.meanCostUsd ?? 0;
  return (
    <div className="space-y-3">
      <dl className="flex flex-wrap gap-x-5 gap-y-2 tabular-nums">
        {MODEL_METRICS.map((m) => (
          <div key={m.key}>
            <dt className="text-[0.6875rem] text-muted-foreground">{m.short}</dt>
            <dd className="text-sm">{formatModelMetric(group, m.key)}</dd>
          </div>
        ))}
        <div>
          <dt className="text-[0.6875rem] text-muted-foreground">Mean cost</dt>
          <dd className="text-sm">{usd(total)}</dd>
        </div>
      </dl>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(8rem,1fr))] gap-3">
        {BAR_PHASES.map((phase) => {
          const cost = group.phases[phase];
          const mean = cost?.meanCostUsd ?? 0;
          return (
            <div key={phase} className="min-w-0">
              <h4 className="flex items-center gap-1.5 text-xs font-medium">
                <i
                  aria-hidden
                  className="inline-block size-2 rounded-sm"
                  style={{ background: PHASE_STYLE[phase].color }}
                />
                {PHASE_STYLE[phase].label}
              </h4>
              <p className="text-sm font-medium tabular-nums">
                {usd(mean)}{" "}
                <span className="text-xs font-normal text-muted-foreground">
                  {total > 0 ? `${Math.round((mean / total) * 100)}%` : ""}
                </span>
              </p>
              <ul className="mt-0.5 space-y-0.5 text-muted-foreground">
                {(cost?.models ?? []).map((share) => (
                  <li key={share.model ?? "unknown"} className="flex justify-between gap-2 tabular-nums">
                    <span className="min-w-0 break-words">{modelLabel(share.model)}</span>
                    <span>{Math.round(share.share * 100)}%</span>
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
      </div>
      {other > 0 ? (
        <p className="text-muted-foreground">
          Other runs on these tasks (import, questions, custom automations) add {usd(other)} per task.
        </p>
      ) : null}
    </div>
  );
}
