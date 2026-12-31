import type { Project, TaskDetail } from "@repo/contracts";
import { useMemo, useRef, type ReactNode, type RefObject } from "react";

import { useEpicFilter, useSetEpicFilter } from "~/components/board/boardNavigation";
import { CardGroup, CardHeading } from "~/components/shared/CardGroup";
import { ScrollArea } from "~/components/ui/scroll-area";
import { cn } from "~/lib/utils";
import { useSettingsSelect } from "~/state/queries";
import { useSectionLayout, useTaskPanelPrefs } from "~/state/ui";
import { EpicChildren } from "./EpicChildren";
import { hasNoStep, NowCard } from "./NowCard";
import { isFolded, isGroup, PART_TITLES, shownBlocks, type ShownBlock } from "./pageLayout.logic";
import type { PlanEditorMode } from "./PlanEditor";
import {
  NAV_ATTRIBUTE,
  NAV_TOP,
  sectionAttention,
  summarizeSection,
  type SectionColumn,
  type SectionId,
  type TaskPanelLayout,
} from "./sections.logic";
import { TaskLayoutContext } from "./taskLayout";
import { SectionFrameContext, type SectionFrame } from "./TaskSection";
import { TaskSectionNav } from "./TaskSectionNav";
import { TaskTitle } from "./TaskTitle";
import type { PlanActions } from "./usePlanActions";
import { useSectionRuns } from "./useSectionRuns";

/**
 * The task as one page: its title, Now, the description and the plan, then a folded row for everything else, in the
 * groups Work, Settings and History. The user can move and hide all of it below Now (SectionsMenu). In a `wide` task
 * window a second column beside it holds what sits there, scrolling on its own.
 */
export function TaskPage({
  task,
  layout,
  projects,
  exclude,
  actions,
  rootRef,
  wide,
  onOpenEditor,
  titleActions,
  render,
}: {
  task: TaskDetail;
  layout: TaskPanelLayout;
  projects: ReadonlyArray<Project>;
  /** The sections that don't apply to this task, whatever the layout says. */
  exclude: ReadonlyArray<SectionId>;
  actions: PlanActions;
  rootRef: RefObject<HTMLDivElement | null>;
  wide: boolean;
  onOpenEditor: (mode: PlanEditorMode) => void;
  titleActions: ReactNode;
  render: (id: SectionId) => ReactNode;
}) {
  const inWindow = layout === "window";
  const mainRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const showSideNav = useTaskPanelPrefs((s) => s.showSideNav);
  const setEpicFilter = useSetEpicFilter();
  const boardEpicFilter = useEpicFilter();
  const sections = useSectionLayout();
  // With no plan, Now offers to write one, and an empty Plan card would say it again.
  const planInNow = task.phases.length === 0 && !hasNoStep(task);
  const blocks = shownBlocks(sections, planInNow ? [...exclude, "plan"] : exclude);
  // With nothing in the side column, one column rather than an empty strip beside it.
  const split = wide && blocks.some((block) => block.column === "rail");
  const top = (
    <div {...{ [NAV_ATTRIBUTE]: NAV_TOP }} className="flex flex-col gap-5">
      <div className="px-1 sm:px-2">
        <TaskTitle task={task} project={projects.find((p) => p.id === task.projectId)} actions={titleActions} />
      </div>
      <NowCard task={task} actions={actions} onWritePlan={onOpenEditor} />
      {task.kind === "epic" ? (
        <EpicChildren task={task} boardFilter={boardEpicFilter} onFilter={(epicId) => void setEpicFilter(epicId)} />
      ) : null}
    </div>
  );
  const show = (shown: ReadonlyArray<ShownBlock>) =>
    shown.map(({ id, sections: ids }) => (
      <Block key={id} id={id}>
        {ids.map((section) => (
          <Managed key={section} id={section} task={task} look={isGroup(id) ? "row" : "card"}>
            {render(section)}
          </Managed>
        ))}
      </Block>
    ));
  const inColumn = (column: SectionColumn) => show(blocks.filter((block) => block.column === column));
  return (
    <TaskLayoutContext value={{ layout }}>
      <div data-task-page className="flex size-full">
        {/* The container the rows' @ queries see, so they fit the room the side nav leaves them. */}
        <div ref={rootRef} data-task-layout={layout} className="@container h-full min-w-0 flex-1">
          {split ? (
            <div className="grid size-full grid-cols-[minmax(0,1fr)_23rem] grid-rows-[minmax(0,1fr)]">
              <ScrollArea scrollFade viewportRef={mainRef} className={COLUMN_SCROLLBAR_CLASS}>
                <div className="@container flex min-w-0 flex-col gap-6 px-6 pt-6 pb-10">
                  <TaskLayoutContext value={{ layout, column: "main" }}>
                    {top}
                    {inColumn("main")}
                    <HiddenNote />
                  </TaskLayoutContext>
                </div>
              </ScrollArea>
              {/* The border sits on the scroll area, outside its fade, so it runs unbroken from the header down. */}
              <ScrollArea
                scrollFade
                viewportRef={railRef}
                radius="none"
                role="complementary"
                aria-label="More about the task"
                className={cn("border-s border-border/65", COLUMN_SCROLLBAR_CLASS)}
              >
                {/* A container of its own: the rows in it fit themselves to the column's width, not the window's. */}
                <div className="@container flex min-w-0 flex-col gap-6 px-4 pt-5 pb-10">
                  <TaskLayoutContext value={{ layout, column: "rail" }}>{inColumn("rail")}</TaskLayoutContext>
                </div>
              </ScrollArea>
            </div>
          ) : (
            <ScrollArea scrollFade viewportRef={mainRef}>
              <div
                className={cn(
                  "flex min-w-0 flex-col gap-6 px-3 pt-4 pb-10",
                  // The window keeps clear of a phone's home bar itself.
                  inWindow ? "sm:px-6 sm:pt-6" : "pb-[calc(env(safe-area-inset-bottom)+--spacing(10))]",
                )}
              >
                {top}
                {show(blocks)}
                <HiddenNote />
              </div>
            </ScrollArea>
          )}
        </div>
        {showSideNav ? (
          <TaskSectionNav task={task} blocks={blocks} twoColumns={split} mainRef={mainRef} railRef={railRef} />
        ) : null}
      </div>
    </TaskLayoutContext>
  );
}

/**
 * Each column's scrollbar starts right at the header's bottom line, meeting the side column's border, instead of the
 * usual inset at the top.
 */
const COLUMN_SCROLLBAR_CLASS = "[&>[data-slot=scroll-area-scrollbar][data-orientation=vertical]]:mt-0";

/** Work, Settings or History is a card with a row for each section; Description and Plan draw their own. */
function Block({ id, children }: { id: ShownBlock["id"]; children: ReactNode }) {
  if (!isGroup(id)) return children;
  return (
    <section aria-label={PART_TITLES[id]} className="space-y-2.5">
      <CardHeading title={PART_TITLES[id]} />
      {/* Clipped, not hidden: a hidden overflow would be what an open section's header sticks to. */}
      <CardGroup className="overflow-clip">{children}</CardGroup>
    </section>
  );
}

function HiddenNote() {
  const hidden = useSectionLayout().hidden.length;
  const showAll = useTaskPanelPrefs((s) => s.showAllSections);
  if (!hidden) return null;
  return (
    <p className="px-3 text-xs text-muted-foreground sm:px-4">
      {hidden === 1 ? "1 hidden section" : `${hidden} hidden sections`} ·{" "}
      <button
        type="button"
        className="cursor-pointer rounded-sm underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring"
        onClick={showAll}
      >
        Show
      </button>
    </p>
  );
}

/** Gives a section its place: folded or open, and what it says folded. */
function Managed({
  id,
  task,
  look,
  children,
}: {
  id: SectionId;
  task: TaskDetail;
  look: SectionFrame["look"];
  children: ReactNode;
}) {
  const folded = isFolded(useSectionLayout(), id);
  const opened = useTaskPanelPrefs((s) => s.openedForVisit.includes(id));
  const toggle = useTaskPanelPrefs((s) => s.toggleSection);
  const globalReview = useSettingsSelect((settings) => settings.autoReview) ?? false;
  const expanded = opened || !folded;
  const runs = useSectionRuns(task);
  const summary = expanded ? "" : summarizeSection(id, task, undefined, globalReview, runs);
  const attention = expanded ? null : sectionAttention(id, task, runs);
  const frame = useMemo<SectionFrame>(
    () => ({ look, expanded, onToggle: () => toggle(id), summary, attention }),
    [id, look, expanded, summary, attention, toggle],
  );
  return (
    // What the side nav's scroll-spy and jumps look for (TaskSectionNav), and Now's Show findings.
    <div {...{ [NAV_ATTRIBUTE]: id }} className="scroll-mt-4">
      <SectionFrameContext value={frame}>{children}</SectionFrameContext>
    </div>
  );
}
