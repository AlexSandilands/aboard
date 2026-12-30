import { movedAwayMessage, storageKey, type MovedAwayNow, type Project, type TaskDetail } from "@repo/contracts";
import { ArrowRightLeftIcon, FileQuestionIcon, Maximize2Icon, XIcon } from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";

import { Button } from "~/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "~/components/ui/empty";
import { Skeleton } from "~/components/ui/skeleton";
import { RESIZABLE_WIDTH_PROPERTY, useResizableWidth, type ResizableWidthHandlers } from "~/hooks/useResizableWidth";
import { taskGone } from "./taskGone.logic";
import { CardGroup } from "~/components/shared/CardGroup";
import { cn } from "~/lib/utils";
import { boardTransitionRunning } from "~/lib/boardMotion";
import { slideDuration, slideOffset, slidesOn, startSlide } from "~/lib/slide";
import { useReadOnly } from "~/state/connection";
import { useBoardProjects, useSailRuns, useTaskDetail } from "~/state/queries";
import { AttachmentSourceProvider } from "~/components/attachments/AttachmentSource";
import { useTaskView } from "~/state/taskView";
import { usePanel } from "~/state/ui";
import { SailSection } from "~/components/sail/SailSection";
import { ReviewSection } from "~/components/review/ReviewSection";
import { DescriptionSection } from "./DescriptionSection";
import { LinksSection } from "./LinksSection";
import { Logbook } from "./Logbook";
import { PanelTaskLinksProvider } from "./PanelTaskLinks";
import { PlanEditor, type PlanEditorMode } from "./PlanEditor";
import { PlanTimeline } from "./PlanTimeline";
import { PropertiesSection } from "./PropertiesSection";
import { RelationsSection } from "./RelationsSection";
import { ScreenshotsSection } from "./ScreenshotsSection";
import { SessionsSection } from "./SessionsSection";
import { UsageSection } from "./UsageSection";
import { TaskActions } from "./TaskActions";
import { TaskPage } from "./TaskPage";
import { ClosePanelButton, PANEL_TOP_BAR_CLASS, TaskPanelHeader, WINDOW_TOP_BAR_CLASS } from "./TaskPanelHeader";
import { TaskSectionNavSkeleton } from "./TaskSectionNav";
import { usePlanActions } from "./usePlanActions";
import { SECTION_IDS, sectionApplies, type SectionId, type TaskPanelLayout } from "./sections.logic";

const MIN_WIDTH = 380;
const DEFAULT_WIDTH = 540;
const EMPTY_PROJECTS: ReadonlyArray<Project> = [];

/**
 * Highest usePanel.planEditorRequest already acted on. Module-level so a request made just
 * before the panel mounts (e.g. a "Write plan" toast that also opens the panel) is still seen.
 */
let handledPlanEditorRequest = 0;

/**
 * Docked, resizable task detail panel for `?task=<id>`. `closing` plays the slide-out, after which
 * `onClosed` lets the parent unmount it. While the task shows in the task window (`inWindow`) the panel keeps its
 * width with a placeholder, so the board doesn't reflow, and the task's contents live in the window alone: they have
 * side effects that must run once (`useTaskView`, the plan editor request).
 */
export function TaskPanel({
  taskId,
  inWindow = false,
  closing = false,
  slideIn = true,
  onClose,
  onClosed,
}: {
  taskId: string;
  inWindow?: boolean;
  closing?: boolean;
  /** False for a panel that is restored, not opened (see `panelRestored`): it appears in place. Closing still slides. */
  slideIn?: boolean;
  onClose: () => void;
  onClosed?: () => void;
}) {
  const maxWidth = Math.max(MIN_WIDTH, Math.round((typeof window === "undefined" ? 1600 : window.innerWidth) * 0.7));
  const { width, handlers } = useResizableWidth({
    storageKey: storageKey("panel-width"),
    defaultWidth: DEFAULT_WIDTH,
    minWidth: MIN_WIDTH,
    maxWidth,
    edge: "left",
  });

  const asideRef = useRef<HTMLElement>(null);
  const contentsRef = useRef<HTMLDivElement>(null);
  usePanelSlide(asideRef, contentsRef, closing, slideIn, onClosed);

  return (
    <aside
      ref={asideRef}
      aria-label="Task details"
      data-task-panel
      aria-hidden={closing || undefined}
      inert={closing}
      className="relative z-20 flex h-full min-h-0 max-w-[min(70vw-env(safe-area-inset-left)-env(safe-area-inset-right),100%)] shrink-0"
      style={{ [RESIZABLE_WIDTH_PROPERTY]: `${width}px`, width: `var(${RESIZABLE_WIDTH_PROPERTY})` } as CSSProperties}
    >
      <ResizeHandle handlers={handlers} />
      {/* Keeps the contents at the panel's full width (at least MIN_WIDTH) and is the container the @ queries see.
          Their cap leaves out a phone's notch and corners, which fits them beside a sidebar in full there. The aside
          also stops at the room there is; the contents can't go by its width, which moves in a slide.
          Pinned to the right edge, so it slides on its own transform while the aside's width opens the board up. The
          aside's z-20 puts the whole panel above the board's sticky column headers, which the contents cover when the
          window is narrower than MIN_WIDTH / 70vw. It has to be on the aside: the aside's view-transition-name makes it
          a stacking context, so a z-index on the contents alone would only count inside it. */}
      <div
        ref={contentsRef}
        data-panel-contents=""
        className="@container absolute inset-y-0 right-0 z-20 flex min-h-0 max-w-[calc(70vw-env(safe-area-inset-left)-env(safe-area-inset-right))] flex-col border-l border-border bg-background"
        style={{ width: `var(${RESIZABLE_WIDTH_PROPERTY})`, minWidth: MIN_WIDTH }}
      >
        {inWindow ? <InWindowPlaceholder /> : <TaskPanelContent key={taskId} taskId={taskId} onClose={onClose} />}
      </div>
    </aside>
  );
}

/**
 * Slides the panel in from the window's right edge when it mounts and out again when `closing`, then calls
 * `onClosed`, with the board making room at the same time (see `lib/slide.ts`): the aside is the room and the
 * contents, pinned to its right edge, the mover. A toggle mid-slide turns around from where the panel is.
 */
function usePanelSlide(
  asideRef: RefObject<HTMLElement | null>,
  contentsRef: RefObject<HTMLElement | null>,
  closing: boolean,
  slideIn: boolean,
  onClosed?: () => void,
) {
  const closed = useEffectEvent(() => onClosed?.());
  // Only the mount's value counts: the opening is the one slide a restored panel skips.
  const [skipOpening] = useState(!slideIn);
  useLayoutEffect(() => {
    const aside = asideRef.current;
    const contents = contentsRef.current;
    if (!aside || !contents) return;
    // Only the mount's opening is skipped: a slide already running or held (the panel closing, then reopened before it
    // left) is turned around as usual.
    if (skipOpening && !closing && slidesOn(contents, aside).length === 0) return;
    // In a board transition the router's View Transition moves the panel and the board (index.css).
    const duration = boardTransitionRunning() ? 0 : slideDuration();
    if (duration === 0) {
      if (closing) closed();
      return;
    }
    const width = contents.offsetWidth;
    // How far the contents sit right of where they rest; the aside is that much narrower.
    const from = slidesOn(contents, aside).length > 0 ? slideOffset(contents) : closing ? 0 : width;
    const to = closing ? width : 0;
    const { slide } = startSlide({
      mover: contents,
      room: aside,
      from,
      to,
      roomFrom: width - from,
      roomTo: width - to,
      width,
      duration,
      // Closed, it stays out of view until AppLayout unmounts it.
      fill: closing,
    });
    if (closing) slide.addEventListener("finish", () => closed());
  }, [asideRef, contentsRef, closing, skipOpening]);
}

// Adapted from T3 Code (preview/RightPanelResizeHandle.tsx), MIT — see NOTICE.
function ResizeHandle({ handlers }: { handlers: ResizableWidthHandlers }) {
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize task panel"
      className="group absolute inset-y-0 -left-1 z-20 w-2 cursor-col-resize select-none"
      {...handlers}
    >
      <span
        aria-hidden
        className="pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-transparent transition-colors duration-150 group-hover:bg-border group-active:bg-primary/60"
      />
    </div>
  );
}

/** What the docked panel shows behind the task window, which has the task. */
function InWindowPlaceholder() {
  return (
    <div
      data-in-window-placeholder=""
      className="flex flex-1 flex-col items-center justify-center gap-2 text-xs text-muted-foreground"
    >
      <Maximize2Icon className="size-4" />
      Open in a window
    </div>
  );
}

/**
 * The task's details: the top bar, the body and the plan editor. Rendered once, in the docked panel or in the task
 * window (`layout`), never both.
 */
export function TaskPanelContent({
  taskId,
  layout = "panel",
  onClose,
  onDock,
}: {
  taskId: string;
  layout?: TaskPanelLayout;
  onClose: () => void;
  /** The window's Dock button. */
  onDock?: (() => void) | undefined;
}) {
  const detail = useTaskDetail(taskId);
  useTaskView(taskId, detail.data?.links.some((l) => l.kind === "pr" && l.ref !== null) ?? false);
  const projects = useBoardProjects() ?? EMPTY_PROJECTS;
  const [editor, setEditor] = useState<{ open: boolean; mode: PlanEditorMode; session: number }>({
    open: false,
    mode: "outline",
    session: 0,
  });
  const openEditor = (mode: PlanEditorMode) => setEditor((e) => ({ open: true, mode, session: e.session + 1 }));

  // The board asks for the plan editor after a PLAN_REQUIRED drop; it opens once the detail loads.
  const planEditorRequest = usePanel((s) => s.planEditorRequest);
  const [seenPlanEditorRequest, setSeenPlanEditorRequest] = useState(handledPlanEditorRequest);
  if (planEditorRequest > seenPlanEditorRequest) {
    setSeenPlanEditorRequest(planEditorRequest);
    setEditor((e) => ({ open: true, mode: "outline", session: e.session + 1 }));
  }
  useEffect(() => {
    handledPlanEditorRequest = Math.max(handledPlanEditorRequest, seenPlanEditorRequest);
  }, [seenPlanEditorRequest]);

  const readOnly = useReadOnly();
  // Offline a read can hang, so don't wait for it to fail.
  const neverOpened = readOnly && !detail.data;
  if (detail.isPending && !neverOpened) return <PanelSkeleton layout={layout} onClose={onClose} />;
  // A definite NOT_FOUND wins over a cached detail: the task moved to another board or was deleted.
  const gone = taskGone(detail.error);
  if (gone?.kind === "moved") return <MovedAwayNotice moved={gone.moved} onClose={onClose} />;
  if (!detail.data || gone) {
    const notFound = gone !== null;
    return (
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <FileQuestionIcon />
          </EmptyMedia>
          <EmptyTitle>{notFound ? "Task not found" : "Couldn't load task"}</EmptyTitle>
          <EmptyDescription>
            {notFound
              ? "It may have been deleted or the link is out of date."
              : readOnly
                ? "It wasn't opened before the board went offline. It loads once the board has reconnected."
                : detail.error?.message}
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <div className="flex gap-2">
            {notFound || readOnly ? null : (
              <Button size="sm" variant="outline" onClick={() => void detail.refetch()}>
                Retry
              </Button>
            )}
            <Button size="sm" variant="outline" onClick={onClose}>
              <XIcon />
              Close
            </Button>
          </div>
        </EmptyContent>
      </Empty>
    );
  }

  const task = detail.data;
  const openPlanEditor = () => openEditor("outline");
  return (
    <>
      <TaskPanelHeader
        task={task}
        layout={layout}
        onClose={onClose}
        onDock={onDock}
        onOpenPlanEditor={openPlanEditor}
      />
      <div className="min-h-0 flex-1">
        <PanelTaskLinksProvider>
          <AttachmentSourceProvider
            value={{ taskId: task.id, machineName: task.hold?.machineName ?? null, revision: detail.dataUpdatedAt }}
          >
            <TaskPanelBody
              task={task}
              layout={layout}
              projects={projects}
              onOpenEditor={openEditor}
              titleActions={
                <TaskActions task={task} projects={projects} onClose={onClose} onOpenPlanEditor={openPlanEditor} />
              }
            />
          </AttachmentSourceProvider>
        </PanelTaskLinksProvider>
      </div>
      <PlanEditor
        task={task}
        open={editor.open}
        mode={editor.mode}
        session={editor.session}
        onOpenChange={(open) => setEditor((e) => ({ ...e, open }))}
      />
    </>
  );
}

/** The details' width in the task window, beside the side nav, from which the page has a side column: about 56rem. */
const TWO_COLUMNS_FROM = 896;

/**
 * Whether the element is at least `px` wide, following its resizes. Its layout width, not its box on screen: the task
 * window mounts transformed onto its card or the docked panel (`lib/windowZoom.ts`), and a transform fires no resize.
 */
function useWiderThan(ref: RefObject<HTMLElement | null>, px: number, enabled: boolean): boolean {
  const [wide, setWide] = useState(false);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || !enabled) return;
    const update = () => setWide(element.offsetWidth >= px);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, px, enabled]);
  return enabled && wide;
}

function TaskPanelBody({
  task,
  layout,
  projects,
  onOpenEditor,
  titleActions,
}: {
  task: TaskDetail;
  layout: TaskPanelLayout;
  projects: ReadonlyArray<Project>;
  onOpenEditor: (mode: PlanEditorMode) => void;
  titleActions: ReactNode;
}) {
  const actions = usePlanActions(task.id);
  const rootRef = useRef<HTMLDivElement>(null);
  const wide = useWiderThan(rootRef, TWO_COLUMNS_FROM, layout === "window");
  const hasSailRuns = (useSailRuns({ taskId: task.id }).data?.length ?? 0) > 0;
  const exclude = SECTION_IDS.filter((id) => !sectionApplies(id, task, { hasSailRuns }));
  const render = (id: SectionId) => {
    switch (id) {
      case "description":
        return <DescriptionSection task={task} />;
      case "plan":
        return <PlanTimeline task={task} actions={actions} onOpenEditor={onOpenEditor} />;
      case "review":
        return <ReviewSection task={task} />;
      case "screenshots":
        return <ScreenshotsSection task={task} />;
      case "sessions":
        return <SessionsSection task={task} />;
      case "links":
        return <LinksSection task={task} />;
      case "relations":
        return <RelationsSection task={task} />;
      case "properties":
        return <PropertiesSection task={task} />;
      case "sail":
        return <SailSection task={task} />;
      case "usage":
        return <UsageSection task={task} />;
      case "logbook":
        return <Logbook task={task} projects={projects} />;
    }
  };
  return (
    <TaskPage
      task={task}
      layout={layout}
      projects={projects}
      exclude={exclude}
      actions={actions}
      rootRef={rootRef}
      wide={wide}
      onOpenEditor={onOpenEditor}
      titleActions={titleActions}
      render={render}
    />
  );
}

/** Now, Description and Plan as they load: a card each, with the widths of its lines. */
const SKELETON_CARDS = [
  ["w-4/5", "w-1/2"],
  ["w-2/3", "w-2/5"],
  ["w-4/5", "w-1/2", "w-2/3", "w-2/5"],
];

function PanelSkeleton({ layout, onClose }: { layout: TaskPanelLayout; onClose: () => void }) {
  return (
    <div aria-busy className="flex min-h-0 flex-1 flex-col">
      <div className={layout === "window" ? WINDOW_TOP_BAR_CLASS : PANEL_TOP_BAR_CLASS}>
        {layout === "window" ? null : <ClosePanelButton onClose={onClose} />}
        <Skeleton className="h-4 w-8" />
        <Skeleton className="h-6 w-24" />
      </div>
      <div className="flex min-h-0 flex-1">
        <div className={cn("flex min-w-0 flex-1 flex-col gap-6 px-3 pt-4", layout === "window" && "sm:px-6 sm:pt-6")}>
          <div className="flex flex-col gap-3 px-1 sm:px-2">
            <Skeleton className="h-6 w-3/4" />
            <Skeleton className="h-4 w-40" />
          </div>
          {SKELETON_CARDS.map((lines) => (
            <div key={lines.join()} className="space-y-2.5">
              <Skeleton className="mx-3 h-4 w-20 sm:mx-4" />
              <CardGroup className="flex flex-col gap-3 px-3 py-3.5 sm:px-4">
                {lines.map((width) => (
                  <Skeleton key={width} className={cn("h-4", width)} />
                ))}
              </CardGroup>
            </div>
          ))}
        </div>
        <TaskSectionNavSkeleton />
      </div>
    </div>
  );
}

/** An old link or number of a task that moved to another board: where it is now, and the way there. */
function MovedAwayNotice({ moved, onClose }: { moved: MovedAwayNow; onClose: () => void }) {
  const { now } = moved;
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <ArrowRightLeftIcon />
        </EmptyMedia>
        <EmptyTitle>Moved to another board</EmptyTitle>
        <EmptyDescription>{movedAwayMessage(moved)}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <div className="flex gap-2">
          {now ? (
            // Another board's page: a page load, as switching boards is.
            <Button size="sm" onClick={() => window.location.assign(now.path)}>
              Open it on {now.boardName}
            </Button>
          ) : null}
          <Button size="sm" variant="outline" onClick={onClose}>
            <XIcon />
            Close
          </Button>
        </div>
      </EmptyContent>
    </Empty>
  );
}
