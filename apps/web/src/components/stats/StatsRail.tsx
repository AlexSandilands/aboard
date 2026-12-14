import type { StatsResponse } from "@repo/contracts";
import {
  CoinsIcon,
  GaugeIcon,
  GitMergeIcon,
  GitPullRequestIcon,
  type LucideIcon,
  ScaleIcon,
  ServerIcon,
  TerminalIcon,
  TimerIcon,
  TrendingUpIcon,
  TriangleAlertIcon,
  WorkflowIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { SailIcon } from "~/components/sail/SailIcon";
import {
  SidebarContent,
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
} from "~/components/ui/sidebar";
import { cn } from "~/lib/utils";
import {
  hasStatsCharts,
  type StatsSectionId,
  statsSectionOf,
  visibleStatsCards,
  visibleStatsSections,
} from "./statsNav.logic";
import { StatsSearch } from "./StatsSearch";

const SECTION_ICONS: Record<StatsSectionId, LucideIcon> = {
  "stats.limits": GaugeIcon,
  "stats.throughput": TrendingUpIcon,
  "stats.tokens": CoinsIcon,
  "stats.models": ScaleIcon,
  "stats.cycle-time": TimerIcon,
  "stats.flow": WorkflowIcon,
  "stats.prs": GitPullRequestIcon,
  "stats.pr-flow": GitMergeIcon,
  "stats.sessions": TerminalIcon,
  "stats.sail": SailIcon,
  "stats.fleet": ServerIcon,
  "stats.friction": TriangleAlertIcon,
};

/**
 * The Stats page's contents, in a rail at the window's left: each section, with the chart cards it draws beneath it.
 * A pick scrolls the page to it, and the part being read is highlighted. While the stats load, or when nothing
 * happened, only the sections are listed, and they lead nowhere. A search box above it finds a section or card and
 * jumps to it (`StatsSearch`). Below `md` it is a rail of the sections' icons, and searching expands it over the page
 * with the full list, until a pick or the search's close button, as in Settings.
 */
export function StatsRail({
  data,
  planLimits,
  active,
  onJump,
}: {
  data: StatsResponse | undefined;
  /** Whether the page shows Plan limits, which is on the page whether or not the stats have charts. */
  planLimits: boolean;
  /** The section or card being read, or just picked. */
  active: string | null;
  onJump: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const charted = hasStatsCharts(data);
  const activeSection = active && (charted || active === "stats.limits") ? (statsSectionOf(active)?.id ?? null) : null;

  // The list is taller than a short window: keep the part being read in view. The card when it is shown, else (in the
  // icon rail, or on a section's tiles) its section.
  const listRef = useRef<HTMLUListElement>(null);
  useEffect(() => {
    const lit = Array.from(listRef.current?.querySelectorAll<HTMLElement>("[data-here]") ?? []).filter(
      (element) => element.offsetParent !== null,
    );
    lit.at(-1)?.scrollIntoView({ block: "nearest" });
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- it reads what they render: the lit rows in the DOM
  }, [active, expanded]);

  const jump = (id: string) => {
    setExpanded(false);
    onJump(id);
  };

  return (
    // The wrapper keeps the icon rail's room while the list lies expanded over the page, so the page isn't laid out
    // wider meanwhile (its charts would resize, and a pick would be measured against that layout).
    <div className="flex w-60 shrink-0 max-md:w-14">
      <nav
        aria-label="Stats sections"
        className={cn(
          "flex w-full flex-col border-e bg-sidebar text-sidebar-foreground",
          expanded && "max-md:absolute max-md:inset-y-0 max-md:start-0 max-md:z-10",
        )}
      >
        <StatsSearch
          data={data}
          planLimits={planLimits}
          disabled={!charted}
          onJump={onJump}
          expanded={expanded}
          onExpandedChange={setExpanded}
        >
          <SidebarContent className="overflow-x-hidden">
            <SidebarGroup>
              <SidebarMenu ref={listRef}>
                {visibleStatsSections(data, { planLimits }).map((section) => {
                  const Icon = SECTION_ICONS[section.id];
                  const here = section.id === activeSection;
                  const cards = visibleStatsCards(section, data);
                  return (
                    <SidebarMenuItem key={section.id}>
                      <SidebarMenuButton
                        disabled={!charted && section.id !== "stats.limits"}
                        isActive={here && active === section.id}
                        // Only the item being read is current; `data-here` also marks the section around a lit card.
                        aria-current={here && active === section.id ? "location" : undefined}
                        data-here={here || undefined}
                        title={section.label}
                        // In the icon rail the cards are hidden, so the section's icon stays lit wherever it is scrolled.
                        className={cn(
                          here && !expanded && "max-md:bg-sidebar-row-active max-md:text-sidebar-foreground",
                        )}
                        onClick={() => jump(section.id)}
                      >
                        <Icon />
                        <span className={cn("truncate", !expanded && "max-md:sr-only")}>{section.label}</span>
                      </SidebarMenuButton>
                      {cards.length > 0 ? (
                        <SidebarMenuSub className={cn("mt-0.5 mb-1.5", !expanded && "max-md:hidden")}>
                          {cards.map((card) => (
                            <SidebarMenuSubItem key={card.id}>
                              <SidebarMenuSubButton
                                // oxlint-disable-next-line jsx-a11y/control-has-associated-label -- the label is the children useRender merges in
                                render={<button type="button" />}
                                size="sm"
                                className="w-full text-sidebar-muted-foreground data-[active=true]:text-sidebar-foreground"
                                isActive={active === card.id}
                                aria-current={active === card.id ? "location" : undefined}
                                data-here={active === card.id || undefined}
                                onClick={() => jump(card.id)}
                              >
                                <span>{card.label}</span>
                              </SidebarMenuSubButton>
                            </SidebarMenuSubItem>
                          ))}
                        </SidebarMenuSub>
                      ) : null}
                    </SidebarMenuItem>
                  );
                })}
              </SidebarMenu>
            </SidebarGroup>
          </SidebarContent>
        </StatsSearch>
      </nav>
    </div>
  );
}
