import type { TaskStatus } from "@repo/contracts";
import {
  createContext,
  use,
  useCallback,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import { createStore, useStore, type StoreApi } from "zustand";
import { onRoomChange, pendingRoom } from "~/lib/slide";
import { snapshotCardRects, useBoardFlip } from "./cardMotion";
import {
  canFold,
  columnTemplate,
  rowShift,
  stripColumns,
  stripCount,
  withColumnFolded,
  withColumnOpened,
  withOpenTask,
  withStripCount,
  type StripState,
} from "./columnStrips.logic";

interface OpenOptions {
  /** Moves the focus to the column too, for a press from the keyboard. */
  focus?: boolean;
  /** The piece of the strip that was pressed: its row stays where it is on screen. */
  at?: HTMLElement;
  /** A pointer is holding a card over `at`, at this height: the row stays under it whatever that takes (`release`). */
  pointerY?: number;
}

/** Something on the board that shouldn't move while the columns change around it. */
interface Anchor {
  element: HTMLElement;
  top: number;
  pointerY?: number;
  at: number;
}

/** An anchor is for the commit right after it was set; one that came to nothing must not hold a later one. */
const ANCHOR_MS = 200;

interface StripsState {
  layout: StripState;
  /** The columns drawn as narrow strips now, in board order. The same array for as long as they are the same. */
  strips: ReadonlyArray<TaskStatus>;
}

interface ColumnStrips {
  store: StoreApi<StripsState>;
  openColumn: (status: TaskStatus, options?: OpenOptions) => void;
}

const createStripsStore = () =>
  createStore<StripsState>(() => ({ layout: { count: 0, opened: [], taskColumn: null }, strips: [] }));

/**
 * Read by the cells and epic bands themselves rather than passed down, so a panel that opens re-renders those and not
 * every lane, card and header. It holds a store, and never changes: for a context that does, React walks everything
 * inside it looking for readers, which on a board of 600 cards took longer than the rest of the change.
 */
export const ColumnStripsContext = createContext<ColumnStrips>({ store: createStripsStore(), openColumn: () => {} });

export const useStrips = () => useStore(use(ColumnStripsContext).store, (state) => state.strips);
export const useIsStrip = (status: TaskStatus) =>
  useStore(use(ColumnStripsContext).store, (state) => state.strips.includes(status));
export const useOpenColumn = () => use(ColumnStripsContext).openColumn;

/** Sets the columns `BOARD_GRID_CLASS_NAME` lays out, for everything inside the element it is put on. */
export const boardColumnsStyle = (strips: ReadonlyArray<TaskStatus>) =>
  ({ "--board-columns": columnTemplate(strips) }) as CSSProperties;

/**
 * Which columns are strips, from the width the board has (the window, less the sidebar and the task panel), the columns
 * the user opened and the task that is open. None of it is saved.
 *
 * The width is the board's own, less a scrollbar once one has been seen, and never what is left beside the scrollbar
 * now: that depends on how tall the columns are, so on the strips, and the two could chase each other. While the panel
 * or the sidebar slides it is the width it is going to, so the columns change once rather than at every step.
 */
export function useColumnStrips(input: {
  scrollRef: RefObject<HTMLElement | null>;
  headerRef: RefObject<HTMLElement | null>;
  /** The open task, not deferred: the panel and its column open in one commit. */
  taskId: string | null;
  columnOf: (taskId: string) => TaskStatus | null;
}) {
  const { scrollRef, headerRef, taskId, columnOf } = input;
  const [store] = useState(createStripsStore);
  const { layout, strips } = useStore(store);
  const update = useCallback(
    (change: (layout: StripState) => StripState) =>
      store.setState((current) => {
        const next = change(current.layout);
        if (next === current.layout) return current;
        const nextStrips = stripColumns(next);
        const same = nextStrips.join() === current.strips.join();
        return { layout: next, strips: same ? current.strips : nextStrips };
      }),
    [store],
  );

  const anchor = useRef<Anchor | null>(null);
  const setAnchor = useCallback((element: Element | null | undefined, pointerY?: number) => {
    // The cell, which stays: a card is hidden when its column shrinks, and a strip's button goes when it opens.
    const cell = element?.closest<HTMLElement>("[data-board-cell]");
    // The stuck priority lane stays put anyway, and what is under it wouldn't.
    if (!cell || cell.closest("[data-stuck]")) return;
    anchor.current = { element: cell, top: cell.getBoundingClientRect().top, pointerY, at: performance.now() };
  }, []);

  // Runs with every render of the board, since what an anchor waits for may turn out to change nothing. Before the
  // effects that set one: theirs is for the commit after this one.
  useLayoutEffect(() => {
    const held = anchor.current;
    anchor.current = null;
    if (!held || !scrollRef.current || !headerRef.current || performance.now() - held.at > ANCHOR_MS) return;
    keepInPlace(scrollRef.current, headerRef.current, held);
  });

  // Where the board is held while its columns change: at the open task's row (or the one's just closed), or else at the
  // first row on screen.
  const lastTaskId = useRef<string | null>(null);
  const anchorView = useCallback(() => {
    const scroller = scrollRef.current;
    const header = headerRef.current;
    if (!scroller || !header || (anchor.current && performance.now() - anchor.current.at < ANCHOR_MS)) return;
    const id = lastTaskId.current;
    const card = id && scroller.querySelector<HTMLElement>(`[data-task-card="${CSS.escape(id)}"]`);
    anchor.current = null;
    if (card && onScreen(card, scroller)) setAnchor(card);
    if (!anchor.current) setAnchor(firstRow(scroller, header));
  }, [scrollRef, headerRef, setAnchor]);
  const openTaskChanged = useEffectEvent(() => {
    if (taskId !== null) lastTaskId.current = taskId;
    anchorView();
    update((current) => withOpenTask(current, taskId, taskId === null ? null : columnOf(taskId)));
  });
  // In the commit that opens the panel, as `measure` is: the column opens and the others shrink together.
  useLayoutEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- where the open card is on screen has to be read before the columns change
    openTaskChanged();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the open task changing is the trigger
  }, [taskId]);

  const scrollbar = useRef(0);
  const measure = useEffectEvent(() => {
    const scroller = scrollRef.current;
    const grid = headerRef.current?.firstElementChild;
    if (!scroller || !grid) return;
    scrollbar.current = Math.max(scrollbar.current, scroller.offsetWidth - scroller.clientWidth);
    const style = getComputedStyle(grid);
    const count = stripCount({
      width: Math.round(scroller.getBoundingClientRect().width + pendingRoom()) - scrollbar.current,
      padding: Number.parseFloat(style.paddingLeft) + Number.parseFloat(style.paddingRight),
      gap: Number.parseFloat(style.columnGap),
    });
    if (count === store.getState().layout.count) return;
    anchorView();
    update((current) => withStripCount(current, count));
  });
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    measure();
    // Drawn in the frame that resized: deferred to the next, the board would show one frame too wide for its box.
    const observer = new ResizeObserver(() => flushSync(() => measure()));
    observer.observe(scroller);
    const stop = onRoomChange(() => measure());
    return () => {
      observer.disconnect();
      stop();
    };
  }, [scrollRef]);

  // Opening or folding a column slides the cards to their new places, as sorting one does.
  useBoardFlip(strips);

  /** The column a press just opened or folded, brought into view once it has been drawn. */
  const changed = useRef<{ status: TaskStatus; focus: boolean } | null>(null);
  const openColumn = useCallback(
    (status: TaskStatus, options?: OpenOptions) => {
      snapshotCardRects();
      setAnchor(options?.at, options?.pointerY);
      anchorView();
      changed.current = { status, focus: options?.focus ?? false };
      update((current) => withColumnOpened(current, status));
    },
    [setAnchor, anchorView, update],
  );
  const foldColumn = useCallback(
    (status: TaskStatus, options?: { focus?: boolean }) => {
      snapshotCardRects();
      anchorView();
      changed.current = { status, focus: options?.focus ?? false };
      update((current) => withColumnFolded(current, status));
    },
    [anchorView, update],
  );
  useLayoutEffect(() => {
    const target = changed.current;
    changed.current = null;
    const scroller = scrollRef.current;
    const header = target && headerRef.current?.querySelector<HTMLElement>(`[data-column="${target.status}"]`);
    if (!scroller || !target || !header) return;
    scrollIntoRow(scroller, header);
    // The button that was pressed is gone: its place is taken by the one that takes it back, or the column's first.
    if (target.focus)
      (header.querySelector<HTMLElement>("[data-strip-toggle]") ?? header.querySelector("button"))?.focus({
        preventScroll: true,
      });
  }, [strips, scrollRef, headerRef]);

  const release = useCallback(() => {
    headerRef.current?.style.removeProperty("margin-bottom");
    headerRef.current?.parentElement?.style.removeProperty("padding-bottom");
  }, [headerRef]);

  // A card in a strip is hidden, so it can't keep the keyboard's place: its column's button takes it.
  const focusStrip = useCallback(
    (status: TaskStatus) =>
      headerRef.current
        ?.querySelector<HTMLElement>(`[data-column="${status}"] [data-strip-toggle]`)
        ?.focus({ preventScroll: true }),
    [headerRef],
  );
  useLayoutEffect(() => {
    const cell = document.activeElement?.closest<HTMLElement>("[data-board-cell]");
    const status = strips.find((strip) => strip === cell?.dataset.status);
    if (status) focusStrip(status);
  }, [strips, focusStrip]);

  const value = useMemo<ColumnStrips>(() => ({ store, openColumn }), [store, openColumn]);
  return {
    value,
    strips,
    openColumn,
    foldColumn,
    focusStrip,
    foldable: (status: TaskStatus) => canFold(layout, status),
    release,
  };
}

/** Whether any of a card is between the board's edges. */
function onScreen(card: HTMLElement, scroller: HTMLElement): boolean {
  const rect = card.getBoundingClientRect();
  const box = scroller.getBoundingClientRect();
  return rect.height > 0 && rect.bottom > box.top && rect.top < box.bottom;
}

/** Where the sticky headers end: the columns' own, and the priority lane while it is stuck under it. */
const stickyEdge = (scroller: HTMLElement, header: HTMLElement) =>
  (scroller.querySelector("[data-stuck]") ?? header).getBoundingClientRect().bottom;

/** A cell of the first row to start below the sticky headers, or else of the row that fills the screen. */
function firstRow(scroller: HTMLElement, header: HTMLElement): HTMLElement | null {
  const edge = stickyEdge(scroller, header);
  const end = scroller.getBoundingClientRect().bottom;
  let filling: HTMLElement | null = null;
  for (const cell of scroller.querySelectorAll<HTMLElement>("[data-board-cell]")) {
    if (cell.closest("[data-stuck]")) continue;
    const { top, bottom } = cell.getBoundingClientRect();
    if (top >= edge) return top < end ? cell : filling;
    if (bottom > edge) filling = cell;
  }
  return filling;
}

/** Scrolls the board sideways, just as far as it takes to show the whole of `column`. */
function scrollIntoRow(scroller: HTMLElement, column: HTMLElement) {
  const grid = getComputedStyle(column.parentElement!);
  const box = scroller.getBoundingClientRect();
  const rect = column.getBoundingClientRect();
  const past = rect.right + Number.parseFloat(grid.paddingRight) - (box.left + scroller.clientWidth);
  const before = rect.left - Number.parseFloat(grid.paddingLeft) - box.left;
  if (past > 0) scroller.scrollLeft += past;
  else if (before < 0) scroller.scrollLeft += before;
}

/**
 * Scrolls the board so an anchor is where it was. At either end there may be too little to scroll: under a held card
 * the difference is made up with space above or below the lanes, until the drag ends.
 */
function keepInPlace(scroller: HTMLElement, header: HTMLElement, { element, top, pointerY }: Anchor) {
  const now = element.getBoundingClientRect();
  if (now.height === 0) return;
  const shift = rowShift(top, now, pointerY === undefined ? { edge: stickyEdge(scroller, header) } : { pointerY });
  const before = scroller.scrollTop;
  scroller.scrollTop += shift;
  const short = shift - (scroller.scrollTop - before);
  if (pointerY === undefined || Math.abs(short) < 1) return;
  if (short < 0) {
    header.style.marginBottom = `${-short}px`;
    return;
  }
  const content = header.parentElement!;
  content.style.paddingBottom = `${Number.parseFloat(getComputedStyle(content).paddingBottom) + short}px`;
  scroller.scrollTop += short;
}
