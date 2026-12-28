import type { BoardSnapshot } from "@repo/contracts";
import { useEffect, useEffectEvent, useMemo, useRef, type RefObject } from "react";
import type { TasksView } from "~/components/list/list.logic";
import { isMobileNow } from "~/hooks/useMediaQuery";
import { taskPanelOpen } from "~/lib/windowZoom";
import { useSettings } from "~/state/queries";
import { usePanel } from "~/state/ui";
import type { BoardContextValue } from "./BoardContext";
import { useOpenTask } from "./boardNavigation";
import { cardClickOpens, isPickClick } from "./boardSelection.logic";

/** The task a plain click on a card opened, and whether the docked panel was already open then. */
interface LastClicked {
  id: string;
  at: number;
  panelWasOpen: boolean;
}

/**
 * What the window of a double-click grows out of: its first click opened the panel, so the panel only counts when it
 * was open before that. Otherwise the window comes out of the card that was clicked.
 */
const doubleClickSource = (last: LastClicked | null) => (last && !last.panelWasOpen ? "card" : undefined);

/** How soon after a card's click a second one still counts as its double-click, landing off the card. */
const DOUBLE_CLICK_MS = 600;

const isRecent = (last: LastClicked | null): last is LastClicked =>
  last !== null && performance.now() - last.at <= DOUBLE_CLICK_MS;

/** What a click is meant for itself, wherever the double-click before it began. */
const CONTROLS = "a, button, input, textarea, select, [contenteditable], [role^=menuitem]";

/**
 * The second click of a double-click on a card, when it lands off every card: the board narrows for the panel, and
 * meanwhile the click goes to the page's root (the View Transition's snapshot lies over the page) or, in Firefox, to
 * whatever is under the pointer by then. It still expands the task the first click opened. A second click on a card is
 * the card's own (`cardClickOpens`), which forgets the first one.
 */
function useDoubleClickOutsideCards(
  lastClickedRef: RefObject<LastClicked | null>,
  expand: (last: LastClicked) => void,
) {
  const onClick = useEffectEvent((event: MouseEvent) => {
    const last = lastClickedRef.current;
    if (event.detail !== 2 || event.altKey || isPickClick(event)) return;
    // On a phone the first tap opened the window already.
    if (!isRecent(last) || isMobileNow()) return;
    if (event.target instanceof Element && event.target.closest(CONTROLS)) return;
    lastClickedRef.current = null;
    expand(last);
  });
  useEffect(() => {
    const listener = (event: MouseEvent) => onClick(event);
    window.addEventListener("click", listener);
    return () => window.removeEventListener("click", listener);
  }, []);
}

/** What the cards of the board, and the rows of the list, need from the view they are in (`BoardContext`). */
export function useCardContext(board: BoardSnapshot, view: TasksView): BoardContextValue {
  const openTask = useOpenTask();
  const settings = useSettings().data;
  // The task the last plain click opened, which the second click of a double-click expands.
  const lastClickedRef = useRef<LastClicked | null>(null);
  useDoubleClickOutsideCards(
    lastClickedRef,
    (last) => void openTask(last.id, { reveal: false, expanded: true, from: doubleClickSource(last) }),
  );
  const suppressClickRef = useRef(false);
  return useMemo<BoardContextValue>(() => {
    const open = (id: string) => {
      lastClickedRef.current = { id, at: performance.now(), panelWasOpen: taskPanelOpen() };
      void openTask(id, { reveal: false, expanded: false });
    };
    return {
      view,
      openTask: (id, click) => {
        switch (cardClickOpens(click)) {
          case "open":
            return open(id);
          case "window":
            return void openTask(id, { reveal: false, expanded: true });
          case "expand": {
            const last = lastClickedRef.current;
            // On a phone the first tap opened the window already. Unless it was meant for something else, such as
            // closing a menu: then this is the card's first.
            if (isMobileNow()) return isRecent(last) ? undefined : open(id);
            // The task the first click opened, by id: its navigation may not have landed yet, and the card under
            // this click may be another one, moved there as the board narrowed.
            lastClickedRef.current = null;
            return void openTask(last?.id ?? id, { reveal: false, expanded: true, from: doubleClickSource(last) });
          }
          case "none":
            return;
        }
      },
      revealTask: (id) => void openTask(id),
      openPlanEditor: (id) => void openTask(id, { reveal: false }).then(() => usePanel.getState().requestPlanEditor()),
      suppressClickRef,
      t3: board.integrations.t3,
      settings,
      projects: board.projects,
      labelColors: board.labelColors,
    };
  }, [view, openTask, board.integrations.t3, settings, board.projects, board.labelColors]);
}
