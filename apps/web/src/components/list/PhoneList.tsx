import { TASK_STATUSES, type TaskStatus, type TaskSummary } from "@repo/contracts";
import { memo, useDeferredValue, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { STATUS_ORDER } from "~/components/board/board.logic";
import { cn } from "~/lib/utils";
import { useListView } from "~/state/ui";
import { attentionDot, flattenGroups, pageAt, type ListGroups } from "./list.logic";
import { ListEmpty } from "./ListEmpty";
import { PhoneCard, PhoneRow } from "./PhoneCard";
import { StatusTabs } from "./StatusTabs";
import { useKeepFocus } from "./useKeepFocus";
import { useListReveal } from "./useListReveal";

/** How long the pages must have kept still for a swipe to be over. Safari has no `scrollend` to say so. */
const SETTLE_MS = 120;

const panelId = (status: TaskStatus) => `list-page-${status}`;

interface PhoneListProps {
  groups: ListGroups;
  /** What a search found outside the chosen projects. */
  others: ReadonlyArray<TaskSummary>;
  narrowed: boolean;
  showProject: boolean;
  search: string;
}

/** The list on a phone: a page per status, or the results while something is searched for. */
export function PhoneList(props: PhoneListProps) {
  return props.search.trim() === "" ? <Pages {...props} /> : <Results {...props} />;
}

/**
 * A page per status, side by side: a swipe or a tap on a tab goes to another. The browser scrolls and snaps them, so a
 * swipe follows the finger; the tab follows once a page is more than half in view.
 */
function Pages({ groups, others, narrowed, showProject, search }: PhoneListProps) {
  const page = useListView((s) => s.page);
  const setPage = useListView((s) => s.setPage);
  // The page the scroll rests on. The others can't be reached by Tab or a screen reader, but only once a swipe is over:
  // taking the page under the finger out of reach could end its touch.
  const [settled, setSettled] = useState(page);
  // The page that shows first, then the rest.
  const drawAll = useDeferredValue(true, false);
  const pages = useRef<HTMLDivElement>(null);
  useKeepFocus(pages);
  /** Where a tap on a tab is scrolling to, so the pages it passes don't take the tab. */
  const heading = useRef<TaskStatus | null>(null);
  const width = useRef(0);
  const timer = useRef(0);

  const settle = () => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      const box = pages.current;
      heading.current = null;
      if (!box || box.clientWidth === 0) return;
      const at = STATUS_ORDER[pageAt(box.scrollLeft, box.clientWidth, STATUS_ORDER.length)]!;
      setPage(at);
      setSettled(at);
    }, SETTLE_MS);
  };
  const scrollTo = (status: TaskStatus, behavior: ScrollBehavior) => {
    const box = pages.current;
    if (!box) return;
    heading.current = status;
    box.scrollTo({ left: STATUS_ORDER.indexOf(status) * box.clientWidth, behavior });
    settle();
  };
  const goTo = (status: TaskStatus) => {
    setPage(status);
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    scrollTo(status, still ? "instant" : "smooth");
  };
  const align = useEffectEvent(() => {
    const box = pages.current;
    // Nothing to align to while it is hidden, and its width comes back with a resize.
    if (!box || box.clientWidth === 0 || box.clientWidth === width.current) return;
    width.current = box.clientWidth;
    scrollTo(useListView.getState().page, "instant");
  });
  // Before it is painted, or the first page would flash by.
  useLayoutEffect(() => align(), []);
  useEffect(() => {
    // A turned phone: the pages change width under the scroll position.
    const observer = new ResizeObserver(() => align());
    observer.observe(pages.current!);
    return () => {
      observer.disconnect();
      window.clearTimeout(timer.current);
    };
  }, []);

  useListReveal({
    groups,
    others,
    showing: (status) => status === page && status === settled,
    turnTo: (status) => {
      setPage(status);
      setSettled(status);
      scrollTo(status, "instant");
    },
    scroller: () => pages.current?.querySelector<HTMLElement>(`#${panelId(useListView.getState().page)}`) ?? null,
    covered: 0,
  });

  const tabs = useMemo(
    () =>
      TASK_STATUSES.map(({ value, label }) => ({
        id: value,
        label,
        count: groups[value].length,
        dot: attentionDot(groups[value]),
      })),
    [groups],
  );
  return (
    <>
      <StatusTabs tabs={tabs} active={page} onPick={goTo} panelId={panelId} className="h-11.5 px-1" />
      <div
        ref={pages}
        data-board-scroll
        onScroll={() => {
          const box = pages.current!;
          // Pushed by a resize, not swiped.
          if (box.clientWidth !== width.current) return;
          if (heading.current === null)
            setPage(STATUS_ORDER[pageAt(box.scrollLeft, box.clientWidth, STATUS_ORDER.length)]!);
          settle();
        }}
        // A finger on the pages takes over from a tap that is still scrolling them.
        onTouchStart={() => {
          heading.current = null;
        }}
        className="flex min-h-0 flex-1 snap-x snap-mandatory overflow-x-auto overflow-y-hidden overscroll-x-contain bg-background surface-grain [scrollbar-width:none]"
      >
        {TASK_STATUSES.map(({ value }) => (
          <div
            key={value}
            id={panelId(value)}
            role="tabpanel"
            aria-labelledby={`list-tab-${value}`}
            inert={value !== page && value !== settled}
            className="flex w-full shrink-0 snap-start snap-always flex-col overflow-x-hidden overflow-y-auto overscroll-y-contain"
          >
            {!drawAll && value !== page ? null : groups[value].length > 0 ? (
              <Tasks tasks={groups[value]} showProject={showProject} showStatus={false} search={search} />
            ) : narrowed ? (
              <ListEmptyPage anywhere={STATUS_ORDER.some((status) => groups[status].length > 0)} />
            ) : (
              <p className="p-10 text-center text-muted-foreground">Nothing here</p>
            )}
          </div>
        ))}
      </div>
    </>
  );
}

/** An empty page of a narrowed list: the filters' doing only where no page has anything. */
function ListEmptyPage({ anywhere }: { anywhere: boolean }) {
  return anywhere ? <p className="p-10 text-center text-muted-foreground">Nothing here</p> : <ListEmpty />;
}

/** What a search finds, of every status in one list: it would be a guess which page to look on. */
function Results({ groups, others, showProject, search }: PhoneListProps) {
  const box = useRef<HTMLDivElement>(null);
  useKeepFocus(box);
  const found = useMemo(() => flattenGroups(groups), [groups]);
  useListReveal({
    groups,
    others,
    showing: () => true,
    turnTo: () => {},
    scroller: () => box.current,
    covered: 0,
  });
  return (
    <div
      ref={box}
      data-board-scroll
      className="flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto border-t border-border/65 bg-background surface-grain bg-local"
    >
      <p role="status" className="sr-only">
        {found.length + others.length === 1 ? "1 task found" : `${found.length + others.length} tasks found`}
      </p>
      {found.length > 0 ? <Tasks tasks={found} showProject={showProject} showStatus search={search} /> : null}
      {others.length > 0 ? (
        <>
          <h2 className="flex items-center gap-2 px-4 pt-3 pb-1 text-[15px] font-semibold">
            In other projects
            <span className="font-normal text-muted-foreground tabular-nums">{others.length}</span>
          </h2>
          <Tasks tasks={others} showProject showStatus search={search} />
        </>
      ) : null}
      {found.length + others.length === 0 ? <ListEmpty /> : null}
    </div>
  );
}

const Tasks = memo(function Tasks({
  tasks,
  ...shown
}: {
  tasks: ReadonlyArray<TaskSummary>;
  showProject: boolean;
  showStatus: boolean;
  search: string;
}) {
  const compact = useListView((s) => s.compact);
  const Task = compact ? PhoneRow : PhoneCard;
  return (
    <div
      role="list"
      className={cn("flex flex-col pb-[calc(env(safe-area-inset-bottom)+--spacing(6))]", !compact && "gap-3 px-3 pt-3")}
    >
      {tasks.map((task) => (
        <Task key={task.id} task={task} {...shown} />
      ))}
    </div>
  );
});
