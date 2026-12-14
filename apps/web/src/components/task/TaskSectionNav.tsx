import type { TaskDetail } from "@repo/contracts";
import {
  ArrowUpToLineIcon,
  GaugeIcon,
  InfoIcon,
  LinkIcon,
  ListTodoIcon,
  ScrollTextIcon,
  ShieldCheckIcon,
  TagIcon,
  TerminalIcon,
  WorkflowIcon,
  type LucideIcon,
} from "lucide-react";
import { Fragment, useEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";

import { SailIcon } from "~/components/sail/SailIcon";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useScrollSpyJump } from "~/hooks/useScrollSpy";
import { flashElement } from "~/lib/flashElement";
import { cn } from "~/lib/utils";
import { useAppearance, useSectionLayout, useTaskPanelPrefs } from "~/state/ui";
import {
  currentNavId,
  movePosition,
  NAV_ATTRIBUTE,
  NAV_TOP,
  navEntries,
  type NavEntry,
  type NavId,
  type NavPosition,
  type SectionId,
} from "./sections.logic";

const NAV_ICONS: Record<NavId, LucideIcon> = {
  top: ArrowUpToLineIcon,
  labels: TagIcon,
  sessions: TerminalIcon,
  links: LinkIcon,
  review: ShieldCheckIcon,
  sail: SailIcon,
  plan: ListTodoIcon,
  details: InfoIcon,
  usage: GaugeIcon,
  relations: WorkflowIcon,
  logbook: ScrollTextIcon,
};

/**
 * Just below where a jump lands, clear of the scroll area's fade. A collapsed section is only a header tall, so with
 * the spy's usual threshold the one after it would count as read.
 */
const READ_FROM_PX = 40;

/** The strip's room beside the details, shared with the loading skeleton. */
export const SECTION_NAV_CLASS = "relative z-10 w-8 shrink-0";
const STRIP_CLASS = "absolute inset-y-0 end-0 w-8 border-s border-border/65 bg-background";

/**
 * The list opens over the details while the pointer is on it, and for the keyboard. Not on any focus: a clicked entry
 * keeps it, and the list must still close when the pointer leaves. Only opening waits, so passing over the strip
 * doesn't flash the list. `hover` variants don't apply on touch screens, where a tap on an icon just jumps.
 */
const OPEN_LIST_CLASS =
  "transition-[width,box-shadow] duration-150 ease-out motion-reduce:duration-0 group-hover/nav:w-41 group-hover/nav:shadow-lg group-hover/nav:delay-150 group-has-[:focus-visible]/nav:w-41 group-has-[:focus-visible]/nav:shadow-lg";
const OPEN_NAME_CLASS =
  "transition-opacity duration-100 group-hover/nav:opacity-100 group-hover/nav:delay-150 group-has-[:focus-visible]/nav:opacity-100";

/**
 * The strip of section icons on the right edge of the task's details: the part being read is marked, a dot marks a
 * section that needs a look, and a click jumps to the section, opening it for this visit if it is collapsed. Pointing
 * at it opens a named list, unless Appearance says not to; then each icon has a tooltip. In the task window's two
 * columns it lists both, and marks the column last scrolled.
 */
export function TaskSectionNav({
  task,
  exclude,
  twoColumns,
  mainRef,
  railRef,
}: {
  task: TaskDetail;
  exclude: ReadonlyArray<SectionId>;
  twoColumns: boolean;
  /** The scroll areas of the main column (or the only one) and the side column. */
  mainRef: RefObject<HTMLElement | null>;
  railRef: RefObject<HTMLElement | null>;
}) {
  const layout = useSectionLayout();
  const opensOnHover = useAppearance((s) => s.sideNavOpensOnHover);
  const openForVisit = useTaskPanelPrefs((s) => s.openForVisit);
  const [position, setPosition] = useState<NavPosition>({ main: NAV_TOP, rail: null, column: "main" });
  const spy = { attachKey: twoColumns, threshold: READ_FROM_PX };
  const jumpIn = {
    main: useScrollSpyJump(
      mainRef,
      NAV_ATTRIBUTE,
      (id, scrolled) => setPosition((p) => movePosition(p, "main", id, scrolled)),
      spy,
    ),
    rail: useScrollSpyJump(
      railRef,
      NAV_ATTRIBUTE,
      (id, scrolled) => setPosition((p) => movePosition(p, "rail", id, scrolled)),
      spy,
    ),
  };
  const entries = navEntries(task, layout, { exclude, twoColumns });
  const current = currentNavId(position, twoColumns);

  // A short panel scrolls the strip: keep the marked entry in view. The strip alone, where scrollIntoView would
  // scroll what is around it too.
  const listRef = useRef<HTMLUListElement>(null);
  useEffect(() => {
    const list = listRef.current;
    const lit = list?.querySelector<HTMLElement>("[aria-current]")?.parentElement;
    if (!list || !lit) return;
    const above = list.scrollTop - lit.offsetTop;
    const below = lit.offsetTop + lit.offsetHeight - (list.scrollTop + list.clientHeight);
    if (above > 0) list.scrollTop -= above;
    else if (below > 0) list.scrollTop += below;
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- it reads what `current` renders, in the DOM
  }, [current]);

  const jump = ({ id, column }: NavEntry) => {
    const smooth = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (id === NAV_TOP) {
      jumpIn[column]("top", id, { smooth });
      return;
    }
    // Opened and laid out before it is measured: near the end, the section's own height decides how far it can scroll.
    flushSync(() => openForVisit(id));
    const area = (column === "rail" ? railRef : mainRef).current;
    const section = area?.querySelector<HTMLElement>(`[${NAV_ATTRIBUTE}="${id}"]`);
    if (!section) return;
    jumpIn[column](section, id, {
      smooth,
      ...(smooth ? { onLanded: () => flashElement(section, "section-flash") } : {}),
    });
  };

  return (
    <nav aria-label="Task sections" className={cn("group/nav", SECTION_NAV_CLASS)}>
      <ul
        ref={listRef}
        className={cn(
          STRIP_CLASS,
          "flex flex-col gap-0.5 overflow-x-hidden overflow-y-auto overscroll-contain px-0.5 py-1.5 [scrollbar-width:none]",
          opensOnHover && OPEN_LIST_CLASS,
        )}
      >
        {entries.map((entry, index) => (
          <Fragment key={entry.id}>
            {index > 0 && entries[index - 1]!.column !== entry.column ? (
              <li aria-hidden className="mx-1 my-1 shrink-0 border-t border-border/65" />
            ) : null}
            <li className="shrink-0">
              <NavButton
                entry={entry}
                current={entry.id === current}
                opensOnHover={opensOnHover}
                onClick={() => jump(entry)}
              />
            </li>
          </Fragment>
        ))}
      </ul>
    </nav>
  );
}

function NavButton({
  entry,
  current,
  opensOnHover,
  onClick,
}: {
  entry: NavEntry;
  current: boolean;
  opensOnHover: boolean;
  onClick: () => void;
}) {
  const Icon = NAV_ICONS[entry.id];
  const { attention } = entry;
  const dimmed = entry.empty && !current && !attention;
  const button = (
    <button
      type="button"
      aria-current={current ? "location" : undefined}
      onClick={onClick}
      // Reversed, so the icons stay at the right edge as the list opens to their left.
      className={cn(
        "relative flex h-7 w-full cursor-pointer flex-row-reverse items-center gap-2.5 rounded-md px-1.5 text-xs whitespace-nowrap text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        current && "bg-primary/12 text-primary hover:bg-primary/16 hover:text-primary",
      )}
    >
      <Icon aria-hidden className={cn("size-3.75 shrink-0", dimmed && "opacity-50")} />
      <span
        className={cn(
          "min-w-0 flex-1 truncate text-start opacity-0",
          opensOnHover && OPEN_NAME_CLASS,
          dimmed && "text-muted-foreground/75",
        )}
      >
        {entry.title}
      </span>
      {attention ? (
        <>
          <span
            aria-hidden
            className={cn(
              "absolute end-0.5 top-0.5 size-1.75 rounded-full ring-2 ring-background",
              attention.severity === "error" ? "bg-error" : "bg-warning",
            )}
          />
          <span className="sr-only">{attention.message}</span>
        </>
      ) : null}
    </button>
  );
  if (opensOnHover) return button;
  return (
    <Tooltip>
      <TooltipTrigger render={button} />
      <TooltipPopup side="left">
        {entry.title}
        {attention ? ` · ${attention.message}` : ""}
      </TooltipPopup>
    </Tooltip>
  );
}

/** The strip's room while the task loads, so the details don't shift when it arrives. */
export function TaskSectionNavSkeleton() {
  const shown = useTaskPanelPrefs((s) => s.showSideNav);
  return shown ? (
    <div aria-hidden className={SECTION_NAV_CLASS}>
      <div className={STRIP_CLASS} />
    </div>
  ) : null;
}
