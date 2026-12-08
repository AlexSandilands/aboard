import {
  AGENT_HARNESSES,
  type AgentHarness,
  type LimitWindow,
  type ProviderLimits,
  type ProviderLimitsStatus,
} from "@repo/contracts";
import {
  ChevronDownIcon,
  CircleArrowUpIcon,
  CircleSlashIcon,
  LogInIcon,
  type LucideIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useId, useState } from "react";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { useNow } from "~/hooks/useNow";
import { cn } from "~/lib/utils";
import { useProviderLimits, useRefreshProviderLimits } from "~/state/queries";
import { SERIES_COLORS } from "./chartParts";
import {
  canExpand,
  checkedAgo,
  formatUsedPercent,
  type LimitTone,
  limitTone,
  oldestCheck,
  tightestWindow,
  windowDetail,
  windowGroups,
  windowName,
} from "./planLimits.logic";

const TONE_FILL: Record<LimitTone, string> = {
  ok: SERIES_COLORS.primary,
  warning: SERIES_COLORS.warning,
  error: SERIES_COLORS.error,
};
const TONE_TEXT: Record<LimitTone, string> = {
  ok: "",
  warning: "text-warning-foreground",
  error: "text-error-foreground",
};
const STATUS_ICON: Record<Exclude<ProviderLimitsStatus, "ok">, LucideIcon> = {
  error: TriangleAlertIcon,
  signedOut: LogInIcon,
  outdated: CircleArrowUpIcon,
  unsupported: CircleSlashIcon,
};

/** The rows' columns, shared down the list through subgrids so every bar and figure lines up: name, bar, %, chevron. */
const COLUMNS =
  "grid grid-cols-[minmax(0,10rem)_minmax(0,1fr)_auto_1rem] gap-x-3 @max-md:grid-cols-[minmax(0,6.5rem)_minmax(0,1fr)_auto_1rem] @max-md:gap-x-2";
const ROW = "col-span-full grid grid-cols-subgrid items-center";

/**
 * The Stats page's Plan limits section: one card with a row per enabled provider, showing the window nearest its limit,
 * which opens in place to show every window (docs/features/plan-limits.md#the-section). It isn't part of the period's
 * stats, so the project and period pickers leave it alone; it reads when the page opens and on Refresh.
 */
export function PlanLimitsSection({ providers }: { providers: ReadonlyArray<AgentHarness> }) {
  const limits = useProviderLimits(providers);
  const refresh = useRefreshProviderLimits(providers);
  const refreshAfter = limits.data?.refreshAfter ? Date.parse(limits.data.refreshAfter) : null;
  // Ticks faster while Refresh waits out its minute, so it comes back on time.
  const now = useNow(refreshAfter !== null ? 5_000 : 30_000);
  const coolingDown = refreshAfter !== null && refreshAfter > now.getTime();
  const checked = limits.data ? oldestCheck(limits.data.providers) : null;
  const reading = limits.isFetching || refresh.isPending;

  return (
    <section
      id="stats.limits"
      data-stats-nav="stats.limits"
      aria-labelledby="stats.limits-title"
      // The stats below sit 24px down; sections are 40px apart.
      className="scroll-mt-4 space-y-3 pb-4"
    >
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
        <div className="min-w-0 flex-[1_1_20rem]">
          <h2 id="stats.limits-title" className="text-base font-semibold">
            Plan limits
          </h2>
          <p className="text-xs text-muted-foreground">
            How much of each subscription's quota is used, read from this computer's CLI logins. The projects and period
            above don't change it.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2.5 text-xs text-muted-foreground">
          {reading ? (
            <Spinner size="sm" tone="muted" aria-label="Reading plan limits" />
          ) : refresh.isError ? (
            <span className="text-destructive">Couldn't refresh</span>
          ) : checked ? (
            <span>{checkedAgo(checked, now)}</span>
          ) : null}
          <Button
            variant="outline"
            size="sm"
            // After a failed first read, Refresh asks again; otherwise it reads the CLIs again.
            disabled={reading || coolingDown || (!limits.data && !limits.isError)}
            title={coolingDown ? "Refresh reads the CLIs again at most once a minute" : undefined}
            onClick={() => (limits.data ? refresh.mutate() : void limits.refetch())}
          >
            <RefreshCwIcon />
            Refresh
          </Button>
        </div>
      </div>
      <div className="@container rounded-xl border border-border/60 bg-card/40 px-2 py-1.5">
        {limits.data ? (
          <LimitRows rows={limits.data.providers} now={now} />
        ) : limits.isError ? (
          <p className="px-2 py-2.5 text-xs text-destructive">Couldn't read the plan limits.</p>
        ) : (
          <ul className={cn(COLUMNS, "m-0 list-none p-0")}>
            {providers.map((provider) => (
              <li key={provider} className={cn(ROW, "min-h-10 border-border/60 px-2 not-first:border-t")}>
                <span className="truncate text-sm font-medium">{AGENT_HARNESSES[provider].label}</span>
                <span aria-hidden className="block h-3 rounded-sm bg-muted/40" />
                <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Spinner size="xs" tone="muted" aria-label={`Reading ${AGENT_HARNESSES[provider].label}`} />
                  Reading
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

function LimitRows({ rows, now }: { rows: ReadonlyArray<ProviderLimits>; now: Date }) {
  // Rows the user has toggled from how they start: shut, except a lone provider's, which starts open.
  const [toggled, setToggled] = useState<ReadonlySet<AgentHarness>>(new Set());
  const solo = rows.length === 1;
  const toggle = (provider: AgentHarness) =>
    setToggled((prev) => {
      const next = new Set(prev);
      if (!next.delete(provider)) next.add(provider);
      return next;
    });
  return (
    <ul className={cn(COLUMNS, "m-0 list-none p-0")}>
      {rows.map((row) => (
        <ProviderRow
          key={row.provider}
          limits={row}
          now={now}
          open={canExpand(row) && solo !== toggled.has(row.provider)}
          onToggle={() => toggle(row.provider)}
        />
      ))}
    </ul>
  );
}

function ProviderRow({
  limits,
  now,
  open,
  onToggle,
}: {
  limits: ProviderLimits;
  now: Date;
  open: boolean;
  onToggle: () => void;
}) {
  const windowsId = useId();
  const name = AGENT_HARNESSES[limits.provider].label;
  const tightest = limits.status === "ok" ? tightestWindow(limits.windows) : null;
  const rowClass = cn(ROW, "min-h-10 rounded-lg px-2 text-left text-xs");

  let head;
  if (limits.status !== "ok" || !tightest) {
    const status = limits.status === "ok" ? "unsupported" : limits.status;
    const Icon = STATUS_ICON[status];
    head = (
      <div className={rowClass}>
        <span className="truncate text-sm font-medium">{name}</span>
        <p
          className={cn(
            "col-span-2 m-0 flex items-start gap-2 py-2",
            status === "error" ? "text-error-foreground" : "text-muted-foreground",
          )}
        >
          <Icon aria-hidden className="mt-px size-3.5 shrink-0" />
          <span>{limits.message ?? "Nothing to show."}</span>
        </p>
      </div>
    );
  } else {
    const cells = (
      <>
        <span className="truncate text-sm font-medium">{name}</span>
        <Meter window={tightest} />
        <Figure window={tightest} detail={`${windowName(tightest)} · ${windowDetail(tightest, now)}`} />
      </>
    );
    head = canExpand(limits) ? (
      <button
        type="button"
        className={cn(
          rowClass,
          "cursor-pointer outline-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        )}
        aria-expanded={open}
        aria-controls={windowsId}
        onClick={onToggle}
      >
        {cells}
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-4 text-muted-foreground transition-transform motion-reduce:transition-none",
            open && "rotate-180",
          )}
        />
      </button>
    ) : (
      <div className={rowClass}>{cells}</div>
    );
  }

  return (
    <li className={cn(ROW, "border-border/60 not-first:border-t")}>
      {head}
      {open ? (
        <div id={windowsId} className={cn(ROW, "pb-2")}>
          {windowGroups(limits.windows).map(({ group, windows }) => (
            <div key={group ?? ""} className={ROW}>
              {group ? (
                <div className="col-span-full px-2 pt-2 pb-0.5 text-xs text-muted-foreground">{group}</div>
              ) : null}
              {windows.map((window) => (
                <div key={window.id} className={cn(ROW, "px-2 py-1 text-xs")}>
                  <span className="truncate ps-3 text-muted-foreground">{window.label}</span>
                  <Meter window={window} thin />
                  <Figure window={window} detail={windowDetail(window, now)} />
                  {/* With no room beside the bar, the reset goes under it. */}
                  <span className="col-span-2 col-start-2 text-muted-foreground @md:hidden">
                    {windowDetail(window, now)}
                  </span>
                </div>
              ))}
            </div>
          ))}
        </div>
      ) : null}
    </li>
  );
}

/** A window's bar: how much of it is used, in the page's bar style, amber or red near the limit. */
function Meter({ window, thin = false }: { window: LimitWindow; thin?: boolean }) {
  const used = window.usedPercent;
  return (
    <span
      role="meter"
      aria-label={`${windowName(window)} used`}
      aria-valuenow={Math.round(used)}
      aria-valuemin={0}
      aria-valuemax={100}
      className={cn("block rounded-sm bg-muted/40", thin ? "h-2" : "h-3")}
    >
      <span
        className="block h-full rounded-sm"
        // A window barely used still shows a sliver; one not used at all shows none.
        style={{ width: `${used > 0 ? Math.max(used, 1.5) : 0}%`, background: TONE_FILL[limitTone(used)] }}
      />
    </span>
  );
}

/** The % used and, where there is room, which window and when it resets. */
function Figure({ window, detail }: { window: LimitWindow; detail: string }) {
  return (
    <span className="flex items-baseline gap-1.5 whitespace-nowrap tabular-nums">
      <span className={cn("min-w-[2.6em] text-right font-medium", TONE_TEXT[limitTone(window.usedPercent)])}>
        {formatUsedPercent(window.usedPercent)}
      </span>
      <span className="text-muted-foreground @max-md:hidden">{detail}</span>
    </span>
  );
}
