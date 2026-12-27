import { SAIL_ORCHESTRATE, type Project } from "@repo/contracts";
import { PauseIcon } from "lucide-react";
import { useEffect, useRef } from "react";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { markOffScreen } from "~/lib/offScreen";
import { cn } from "~/lib/utils";
import { useNow } from "~/hooks/useNow";
import { useProjectHasOrchestrateWork, useSailOverview, useSailScope, useSailStatus } from "~/state/queries";
import { useSailPlaces } from "~/state/sailFleet";
import { pillActivity, type PillActivity } from "./activity.logic";
import { pillState, pillTooltip, projectActiveRuns, type PillState } from "./sail.logic";
import { formatPillCountdown, pillTimerAt } from "./orchestrate.logic";
import { SailIcon } from "./SailIcon";
import { ScopePopover } from "./ScopePopover";
import { useHeldActivity, useSailActivities } from "./useSailActivities";

/** Border, fill and text per state; the epic button wears them too. */
export const PILL_CLASS_NAME: Record<PillState, string> = {
  off: "border-border/50 text-muted-foreground/55 hover:text-muted-foreground",
  idle: "border-primary/40 bg-primary/8 text-foreground/85 hover:bg-primary/14",
  paused: "border-warning/50 bg-warning/8 text-warning-foreground",
  active: "border-transparent bg-primary/10 text-foreground",
};

/**
 * The pill's classes. Also used by the style gallery to show every state. An active pill shrinks with the lane's
 * header, down to room for its name and the +N badge.
 */
export const pillClassName = (state: PillState) =>
  cn(
    "sail-pill inline-flex h-5.5 cursor-pointer items-center gap-1 rounded-full border px-2 text-2xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
    state === "active" ? "max-w-80 min-w-28" : "shrink-0",
    PILL_CLASS_NAME[state],
  );

/** A tall popover that opens beside its button slides up to fit the window instead of running off its bottom. */
export const SAIL_POPOVER_COLLISIONS = { side: "flip", align: "shift" } as const;

/** The pill's icon, or the epic button's whole content. */
export function PillIcon({ state }: { state: PillState }) {
  return state === "paused" ? (
    <PauseIcon className="size-3" />
  ) : (
    <>
      {state === "active" ? <PillLight /> : null}
      <SailIcon className={cn("sail-pill-icon size-3 shrink-0", state === "active" && "text-primary")} />
    </>
  );
}

/** The arc round an active pill's border and the glow behind it (`.sail-pill` in index.css): they fill the pill around them. */
function PillLight() {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => markOffScreen(ref.current!.parentElement!), []);
  return (
    <>
      <span ref={ref} aria-hidden className="sail-pill-glow" />
      <span aria-hidden className="sail-pill-arc" />
    </>
  );
}

/**
 * The pill's icon and label. While Sail works, what it is doing and how many other runs there are ("Sail · Starting
 * 3 tasks +2"), where only the activity gives way when space is short; otherwise Orchestrate's countdown when there
 * is one ("Sail · 12m").
 */
export function PillLabel({
  state,
  timer,
  activity,
}: {
  state: PillState;
  timer?: string | null;
  activity?: PillActivity | null;
}) {
  if (activity) {
    return (
      <>
        <PillIcon state={state} />
        <span className="shrink-0 font-semibold">Sail</span>
        <span className="shrink-0 text-muted-foreground">·</span>
        <span className="min-w-0 truncate font-normal">{activity.text}</span>
        {activity.others > 0 ? (
          <span className="-me-1 shrink-0 rounded-full bg-primary/20 px-1.5 leading-4 tabular-nums">
            +{activity.others}
          </span>
        ) : null}
      </>
    );
  }
  return (
    <>
      <PillIcon state={state} />
      Sail
      {timer ? <span className="text-muted-foreground tabular-nums">· {timer}</span> : null}
    </>
  );
}

/**
 * The lane header's Sail pill: a lively sweep and what Sail is doing while a run is going in the project, a calm ring
 * when it's on and idle, dim when off. Opens the project's switches. Nothing shows while the catalogue is empty.
 */
export function SailPill({ project }: { project: Project }) {
  const overview = useSailOverview();
  const status = useSailStatus();
  const scope = useSailScope(project.id);
  const hasWork = useProjectHasOrchestrateWork(project.id);
  const orchestrateOn = Boolean(scope.data?.some((e) => e.automation === SAIL_ORCHESTRATE && e.enabled));
  const places = useSailPlaces(orchestrateOn);
  const place = places.data?.find((p) => p.automation === SAIL_ORCHESTRATE && p.projectId === project.id);
  // Minutes are all the pill shows, so a few ticks a minute keep it close enough.
  const now = useNow(15_000, orchestrateOn);
  const { activities } = useSailActivities(projectActiveRuns(status, project.id));
  // Not before the catalogue, which names the automations: a first guess at the words would be held on the pill.
  const activity = useHeldActivity(overview.data ? pillActivity(activities) : null);
  if (!overview.data || overview.data.automations.length === 0) return null;

  // A run that is over keeps the pill lit for as long as its activity stays on it.
  const state = activity ? "active" : pillState(status, project.id, scope.data);
  const timerAt =
    orchestrateOn && state !== "active"
      ? pillTimerAt({
          entries: scope.data,
          paused: status?.paused,
          running: false,
          timeZone: place?.timeZone,
          waiting: !place || place.wait !== null,
          hasWork,
          now,
        })
      : null;
  const timer = timerAt ? formatPillCountdown(timerAt.getTime() - now.getTime()) : null;
  const tooltip = pillTooltip(state, activity?.all ?? "") + (timer ? ` · Orchestrate's next check in ${timer}` : "");
  return (
    <Popover>
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              data-sail-state={state}
              aria-label={`Sail for ${project.title}: ${tooltip}`}
              className={pillClassName(state)}
            />
          }
        >
          <PillLabel state={state} timer={timer} activity={activity} />
        </TooltipTrigger>
        <TooltipPopup>{tooltip}</TooltipPopup>
      </Tooltip>
      <PopoverPopup align="start" width="lg" padding="compact" collisionAvoidance={SAIL_POPOVER_COLLISIONS}>
        <ScopePopover title={project.title} scope={{ kind: "project", id: project.id }} error={scope.error} />
      </PopoverPopup>
    </Popover>
  );
}
