import { taskLabel } from "@repo/contracts";
import type { Project, TaskSummary } from "@repo/contracts";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import { onBoardTransition, type BoardTransition } from "~/lib/boardMotion";
import { slideEase } from "~/lib/slide.logic";
import { useAppearance } from "~/state/ui";
import { isInPriorityLane } from "./board.logic";
import {
  arrowPath,
  curvePath,
  dependencyEdges,
  edgeColor,
  edgeGeometry,
  lerpBox,
  stubDirection,
  union,
  type Box,
  type DependencyEdge,
  type StubDirection,
} from "./dependencies.logic";

/** How far a stub reaches from the card toward where the hidden one is. */
const STUB_LENGTH = 26;
/** Selecting a card (the panel is open) draws its lines softer than hovering one does. */
const SELECTED_OPACITY = 0.55;
/** Cards slide into place for a moment after the board changes; measure again once they have. */
const SETTLE_MS = 350;

interface Layout {
  boxes: ReadonlyMap<string, Box>;
}

/**
 * What the overlay draws while a board transition runs (lib/boardMotion.ts). It is a snapshot of its own then, which
 * the scroller doesn't clip, so its box shrinks to the part of the board on screen (`frame`). `boxes` are where the
 * cards' snapshots are, or null in fade mode, which draws nothing until the board has settled.
 */
interface TransitionView {
  frame: Box;
  boxes: ReadonlyMap<string, Box> | null;
}

/**
 * Lines between the card under the pointer (or the open one) and the cards it blocks and is blocked by: green to
 * what finishing it unblocks, red to what it waits on. Holding Shift draws the whole chain both ways, each level
 * further out a little darker. Related cards that aren't shown (in a collapsed column or lane, or filtered out)
 * get a short stub toward where they are.
 *
 * The overlay sits inside the scrolling content, so scrolling carries it along; it measures the cards' boxes when
 * the focus, the tasks or the content's size change, and, with the priority lane pinned, as the board scrolls (the
 * lane's cards don't scroll with it). It never takes the pointer. While a board transition moves snapshots of the cards
 * (lib/boardMotion.ts), it is a snapshot of its own and follows them, or fades in after (the transitionLines pref).
 */
export function DependencyLines({
  containerRef,
  tasks,
  projects,
  priorityLane,
  pinnedLane,
  selectedTaskId,
  suspended,
}: {
  /** The positioned, scrolling content the lines are drawn over. */
  containerRef: RefObject<HTMLElement | null>;
  tasks: ReadonlyArray<TaskSummary>;
  projects: ReadonlyArray<Project>;
  /** The priority lane is shown, above every project: its cards sit before the first lane. */
  priorityLane: boolean;
  /** The priority lane is pinned: its cards stay put while the content scrolls, so scrolling moves them in it. */
  pinnedLane: boolean;
  selectedTaskId: string | null;
  /** Hidden while a card is being dragged, since cards are moving under it. */
  suspended: boolean;
}) {
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [shift, setShift] = useState(false);
  const [layout, setLayout] = useState<Layout>({ boxes: new Map() });
  const [view, setView] = useState<TransitionView | null>(null);
  /** Counts transitions that ended in fade mode; each fades the lines in. */
  const [fades, setFades] = useState(0);
  const svgRef = useRef<SVGSVGElement>(null);
  /** The cards the lines touch, and how to measure them again, for the transition listener. */
  const wantedRef = useRef<readonly string[]>([]);
  const measureRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const root = containerRef.current;
    if (!root) return;
    const onOver = (event: PointerEvent) => {
      const card = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-task-card]") : null;
      setHoverId(card?.dataset.taskCard ?? null);
      setShift(event.shiftKey);
    };
    const onLeave = () => setHoverId(null);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Shift") setShift(event.type === "keydown");
    };
    const onBlur = () => setShift(false);
    root.addEventListener("pointerover", onOver);
    root.addEventListener("pointerleave", onLeave);
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKey);
    window.addEventListener("blur", onBlur);
    return () => {
      root.removeEventListener("pointerover", onOver);
      root.removeEventListener("pointerleave", onLeave);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKey);
      window.removeEventListener("blur", onBlur);
    };
  }, [containerRef]);

  const focusId = suspended ? null : (hoverId ?? selectedTaskId);
  const hovering = hoverId !== null && !suspended;
  const byId = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const edges = useMemo(() => (focusId ? dependencyEdges(byId, focusId, shift) : []), [byId, focusId, shift]);

  // Every card a line touches, by id, so each is measured once.
  const wanted = useMemo(
    () =>
      focusId && edges.length > 0 ? [...new Set([focusId, ...edges.flatMap((e) => [e.blockerId, e.blockedId])])] : [],
    [focusId, edges],
  );

  useLayoutEffect(() => {
    wantedRef.current = wanted;
  }, [wanted]);

  useLayoutEffect(() => {
    const root = containerRef.current;
    if (!root || wanted.length === 0) {
      setLayout((current) => (current.boxes.size === 0 ? current : { boxes: new Map() }));
      return;
    }
    const measure = () => {
      const origin = root.getBoundingClientRect();
      const boxes = new Map<string, Box>();
      for (const id of wanted) {
        const el = root.querySelector(`[data-task-card="${CSS.escape(id)}"]`);
        if (!el) continue;
        const r = el.getBoundingClientRect();
        boxes.set(id, { left: r.left - origin.left, top: r.top - origin.top, width: r.width, height: r.height });
      }
      setLayout({ boxes });
    };
    measure();
    measureRef.current = measure;
    let frame = 0;
    // Measured and drawn in the frame that resized: the observer runs after layout and before paint. Deferred to the
    // next frame, the lines trailed the cards by a frame while the board reflowed under a sliding panel or sidebar.
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      flushSync(measure);
    });
    observer.observe(root);
    // The pinned lane changes size when it sticks or unsticks, which leaves the content's size alone (a spacer
    // holds it) but moves its cards.
    const pinned = root.querySelector("[data-pinned]");
    if (pinned) observer.observe(pinned);
    // Collapsing a cell or filtering the board adds and removes cards without resizing the content.
    const isCard = (node: Node) =>
      node instanceof Element && (node.matches("[data-task-card]") || node.querySelector("[data-task-card]") !== null);
    const mutations = new MutationObserver((records) => {
      if (!records.some((r) => [...r.addedNodes, ...r.removedNodes].some(isCard))) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    });
    mutations.observe(root, { childList: true, subtree: true });
    const settle = window.setTimeout(measure, SETTLE_MS);
    // A pinned lane's cards move in the content as it scrolls: measure again, once per frame at most.
    const scroller = pinnedLane ? root.closest("[data-board-scroll]") : null;
    let scrollFrame = 0;
    const onScroll = () => {
      if (scrollFrame) return;
      scrollFrame = requestAnimationFrame(() => {
        scrollFrame = 0;
        measure();
      });
    };
    // Captured, since scroll events don't bubble: the stuck lane scrolls inside itself as well.
    scroller?.addEventListener("scroll", onScroll, { passive: true, capture: true });
    return () => {
      scroller?.removeEventListener("scroll", onScroll, { capture: true });
      observer.disconnect();
      mutations.disconnect();
      cancelAnimationFrame(frame);
      cancelAnimationFrame(scrollFrame);
      window.clearTimeout(settle);
      measureRef.current = null;
    };
  }, [containerRef, wanted, pinnedLane]);

  // Smooth board motion moves snapshots of the cards, not the cards: the board is already at its new layout. Follow
  // mode draws each card's box where its snapshot is, every frame; fade mode draws nothing until it is over.
  useEffect(() => {
    let frame = 0;
    let current: BoardTransition | null = null;
    const stop = onBoardTransition((transition) => {
      const root = containerRef.current;
      if (!root) return;
      cancelAnimationFrame(frame);
      current = transition;
      const fade = useAppearance.getState().transitionLines === "fade";
      // Called before the board changes, so these are where the cards are now: where their snapshots start.
      const from = measureCards(root, wantedRef.current);
      // The board's old place shows until the panel or the sidebar slides over it, and its new place as it uncovers
      // it: the lines are drawn over both.
      const oldFrame = visibleFrame(root);
      const first: TransitionView = { frame: toContentBox(root, oldFrame), boxes: fade ? null : toContent(root, from) };
      // Straight onto the overlay as well: the old state is captured before React renders again, and a snapshot of
      // the whole board is costly to take even though it is never shown.
      fitToFrame(svgRef.current, first.frame);
      setView(first);
      const step = () => {
        if (current !== transition) return;
        const progress = slideEase(transition.progress());
        const boxes = new Map<string, Box>();
        // The cards the lines touch can change as it runs (opening a task focuses its card), so each frame takes
        // every card's start from the transition rather than from what was focused when it began.
        for (const id of wantedRef.current) {
          const card = root.querySelector(`[data-task-card="${CSS.escape(id)}"]`);
          if (!card) continue;
          const to = boxOf(card.getBoundingClientRect());
          const start = transition.startBox(card);
          boxes.set(id, start ? lerpBox(boxOf(start), to, progress, transition.stretches(card)) : to);
        }
        const next = { frame: toContentBox(root, union(oldFrame, visibleFrame(root))), boxes: toContent(root, boxes) };
        // Drawn in this frame, not the next: a frame late, the lines trail the cards.
        flushSync(() => setView(next));
        frame = requestAnimationFrame(step);
      };
      const finish = () => {
        // One that another took over ends here too, and must leave the newer one alone.
        if (current !== transition) return;
        current = null;
        cancelAnimationFrame(frame);
        setView(null);
        measureRef.current?.();
        if (fade) setFades((count) => count + 1);
      };
      if (!fade) frame = requestAnimationFrame(step);
      void transition.done.then(finish);
    });
    return () => {
      stop();
      current = null;
      cancelAnimationFrame(frame);
    };
  }, [containerRef]);

  useLayoutEffect(() => {
    const svg = svgRef.current;
    if (fades === 0 || !svg) return;
    const ms = useAppearance.getState().panelAnimationMs;
    if (ms <= 0 || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    svg.animate([{ opacity: 0 }, { opacity: 1 }], { duration: ms, easing: "ease-out" });
  }, [fades]);

  const boxes = view ? view.boxes : layout.boxes;
  const drawn = focusId !== null && edges.length > 0 && boxes?.has(focusId) === true;
  // Through a transition the overlay stays, even with nothing to draw: the browser gives it a snapshot of its own only
  // if it is there when the new state is captured, and opening a task focuses its card just after.
  if (!drawn && !view) return null;

  const laneIndex = (task: TaskSummary) =>
    priorityLane && isInPriorityLane(task) ? -1 : projects.findIndex((p) => p.id === task.projectId);
  const stubCounts = new Map<string, number>();
  const opacity = hovering ? 1 : SELECTED_OPACITY;

  return (
    <svg
      ref={svgRef}
      aria-hidden
      data-dependency-lines
      className="pointer-events-none absolute inset-0 z-5 size-full overflow-visible"
      style={view ? frameStyle(view.frame) : undefined}
      viewBox={view ? frameViewBox(view.frame) : undefined}
    >
      {(drawn ? edges : []).map((edge) => {
        const from = boxes?.get(edge.blockerId);
        const to = boxes?.get(edge.blockedId);
        const color = edgeColor(edge.side, edge.depth);
        // A blocker that is Done no longer holds anything up: its line stays, but faint and dashed.
        const settled = byId.get(edge.blockerId)?.status === "done";
        const style = { opacity: settled ? opacity * 0.6 : opacity };
        const key = `${edge.blockerId}>${edge.blockedId}`;
        if (from && to) {
          const geometry = edgeGeometry(from, to);
          return (
            <g key={key} style={style}>
              <path
                d={curvePath(geometry)}
                fill="none"
                stroke={color}
                strokeWidth={1.75}
                strokeLinecap="round"
                strokeDasharray={settled ? "4 4" : undefined}
              />
              <path d={arrowPath(geometry)} fill={color} />
            </g>
          );
        }
        // One end isn't shown: stub from the one that is toward where the other would be.
        const shownId = from ? edge.blockerId : to ? edge.blockedId : null;
        const hiddenId = from ? edge.blockedId : to ? edge.blockerId : null;
        const shown = shownId ? byId.get(shownId) : undefined;
        const hidden = hiddenId ? byId.get(hiddenId) : undefined;
        const box = shownId ? boxes?.get(shownId) : undefined;
        // The shown end must be a card we measured; an archived task's card is only there with Show archived.
        if (!shown || !hidden || !box) return null;
        const direction = stubDirection(
          { status: shown.status, laneIndex: laneIndex(shown) },
          { status: hidden.status, laneIndex: laneIndex(hidden) },
        );
        const slot = stubCounts.get(`${shown.id}:${direction}`) ?? 0;
        stubCounts.set(`${shown.id}:${direction}`, slot + 1);
        return (
          <Stub
            key={key}
            box={box}
            direction={direction}
            slot={slot}
            label={taskLabel(hidden)}
            edge={edge}
            color={color}
            style={style}
          />
        );
      })}
    </svg>
  );
}

const boxOf = (r: DOMRect): Box => ({ left: r.left, top: r.top, width: r.width, height: r.height });

/** The boxes of the cards with these ids, in the viewport's coordinates. */
function measureCards(root: HTMLElement, ids: readonly string[]): Map<string, Box> {
  const boxes = new Map<string, Box>();
  for (const id of ids) {
    const el = root.querySelector(`[data-task-card="${CSS.escape(id)}"]`);
    if (el) boxes.set(id, boxOf(el.getBoundingClientRect()));
  }
  return boxes;
}

/** Viewport boxes moved into the content's coordinates, which the overlay draws in. */
function toContent(root: HTMLElement, boxes: ReadonlyMap<string, Box>): Map<string, Box> {
  const origin = root.getBoundingClientRect();
  const moved = new Map<string, Box>();
  for (const [id, box] of boxes) moved.set(id, { ...box, left: box.left - origin.left, top: box.top - origin.top });
  return moved;
}

function toContentBox(root: HTMLElement, box: Box): Box {
  const origin = root.getBoundingClientRect();
  return { ...box, left: box.left - origin.left, top: box.top - origin.top };
}

/**
 * The part of the board on screen, in the viewport's coordinates: the scroller's inside, below the sticky column
 * header, which covers the lines at rest too.
 */
function visibleFrame(root: HTMLElement): Box {
  const scroller = root.closest("[data-board-scroll]");
  if (!scroller) return root.getBoundingClientRect();
  const outer = scroller.getBoundingClientRect();
  const top = outer.top + scroller.clientTop;
  const header = root.querySelector("[data-board-column-header]")?.getBoundingClientRect().bottom ?? top;
  const visibleTop = Math.max(top, header);
  return {
    left: outer.left + scroller.clientLeft,
    top: visibleTop,
    width: scroller.clientWidth,
    height: Math.max(0, top + scroller.clientHeight - visibleTop),
  };
}

/** The overlay's box during a transition: the frame, drawing in the content's coordinates through its viewBox. */
const frameStyle = (frame: Box) => ({
  left: frame.left,
  top: frame.top,
  width: frame.width,
  height: frame.height,
  overflow: "hidden",
});

const frameViewBox = (frame: Box) => `${frame.left} ${frame.top} ${frame.width} ${frame.height}`;

function fitToFrame(svg: SVGSVGElement | null, frame: Box) {
  if (!svg) return;
  const style = frameStyle(frame);
  svg.style.left = `${style.left}px`;
  svg.style.top = `${style.top}px`;
  svg.style.width = `${style.width}px`;
  svg.style.height = `${style.height}px`;
  svg.style.overflow = style.overflow;
  svg.setAttribute("viewBox", frameViewBox(frame));
}

/** A short line out of a card, ending in a dot and the number of the card it leads to. */
function Stub({
  box,
  direction,
  slot,
  label,
  edge,
  color,
  style,
}: {
  box: Box;
  direction: StubDirection;
  /** Stubs leaving the same side are spread out so their labels don't overlap. */
  slot: number;
  label: string;
  edge: DependencyEdge;
  color: string;
  style: { opacity: number };
}) {
  const spread = slot * 12;
  const horizontal = direction === "left" || direction === "right";
  const start = horizontal
    ? { x: direction === "right" ? box.left + box.width : box.left, y: box.top + box.height / 2 + spread }
    : { x: box.left + box.width / 2 + spread, y: direction === "down" ? box.top + box.height : box.top };
  const sign = direction === "right" || direction === "down" ? 1 : -1;
  const end = horizontal
    ? { x: start.x + sign * STUB_LENGTH, y: start.y }
    : { x: start.x, y: start.y + sign * STUB_LENGTH };
  const anchor = direction === "left" ? "end" : horizontal ? "start" : "middle";
  const text = horizontal ? { x: end.x + sign * 4, y: end.y + 3 } : { x: end.x, y: end.y + sign * 11 };
  return (
    <g style={style} data-stub={edge.side}>
      <path
        d={`M ${start.x} ${start.y} L ${end.x} ${end.y}`}
        fill="none"
        stroke={color}
        strokeWidth={1.75}
        strokeLinecap="round"
      />
      <circle cx={end.x} cy={end.y} r={2.5} fill={color} />
      <text x={text.x} y={text.y} textAnchor={anchor} fontSize={10} className="font-mono tabular-nums" fill={color}>
        {label}
      </text>
    </g>
  );
}
