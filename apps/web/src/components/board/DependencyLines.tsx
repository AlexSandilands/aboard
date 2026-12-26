import { taskLabel } from "@repo/contracts";
import type { Project, TaskStatus, TaskSummary } from "@repo/contracts";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { onBoardTransitionEnd } from "~/lib/boardMotion";
import { useAppearance } from "~/state/ui";
import { isInPriorityLane } from "./board.logic";
import { cellKey } from "./dnd.logic";
import {
  arrowPath,
  curvePath,
  dependencyEdges,
  edgeColor,
  edgeGeometry,
  sameBox,
  stubDirection,
  type Box,
  type DependencyEdge,
  type StubDirection,
  shouldRemeasure,
} from "./dependencies.logic";

/** How far a stub reaches from the card toward where the hidden one is. */
const STUB_LENGTH = 26;
/** Selecting a card (the panel is open) draws its lines softer than hovering one does. */
const SELECTED_OPACITY = 0.55;
/** Cards slide into place for a moment after the board changes; measure again once they have. */
const SETTLE_MS = 350;

type CellPlace = { rowId: string; status: TaskStatus };

interface Layout {
  boxes: ReadonlyMap<string, Box>;
}

/**
 * Lines between the card under the pointer (or the open one) and the cards it blocks and is blocked by: green to
 * what finishing it unblocks, red to what it waits on. Holding Shift draws the whole chain both ways, each level
 * further out a little darker. A card in a column shrunk to a strip has its lines drawn to the strip. Related cards that
 * aren't shown (in a collapsed column or lane, or filtered out) get a short stub toward where they are.
 *
 * The overlay sits inside the scrolling content, so scrolling carries it along; it measures the cards' boxes when
 * the focus, the tasks or the content's size change, and, with the priority lane pinned, as the board scrolls (the
 * lane's cards don't scroll with it). It never takes the pointer. Smooth board motion moves snapshots of the cards
 * rather than the cards, so the lines are hidden while it runs (index.css) and fade in once it is over.
 */
export function DependencyLines({
  container,
  tasks,
  projects,
  cells,
  strips,
  priorityLane,
  pinnedLane,
  selectedTaskId,
  suspended,
}: {
  /** The positioned, scrolling content the lines are drawn over; null until it has mounted. */
  container: HTMLElement | null;
  tasks: ReadonlyArray<TaskSummary>;
  projects: ReadonlyArray<Project>;
  /** The cell each card is in, by task id (`cellIndex`). */
  cells: ReadonlyMap<string, CellPlace>;
  /** The columns shrunk to strips. */
  strips: ReadonlyArray<TaskStatus>;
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
  const svgRef = useRef<SVGSVGElement>(null);
  /** Measures the cards again, while any are wanted: for the end of a board transition. */
  const measureRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const root = container;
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
  }, [container]);

  const focusId = suspended ? null : (hoverId ?? selectedTaskId);
  const hovering = hoverId !== null && !suspended;
  const byId = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const edges = useMemo(() => (focusId ? dependencyEdges(byId, focusId, shift) : []), [byId, focusId, shift]);

  // Every card a line touches, by id, so each is measured once. The focus comes first.
  const wanted = useMemo(
    () =>
      focusId && edges.length > 0 ? [...new Set([focusId, ...edges.flatMap((e) => [e.blockerId, e.blockedId])])] : [],
    [focusId, edges],
  );

  useLayoutEffect(() => {
    const root = container;
    // Nothing to draw then (render returns early without edges), and the next focus measures before it paints, so
    // the boxes left from the last one are never shown.
    if (!root || wanted.length === 0) return;
    const startedAt = performance.now();
    let retryFrame = 0;
    const measure = () => {
      const origin = root.getBoundingClientRect();
      const boxes = new Map<string, Box>();
      for (const id of wanted) {
        const el = shownEnd(root, id, strips, cells.get(id));
        if (!el) continue;
        const r = el.getBoundingClientRect();
        boxes.set(id, { left: r.left - origin.left, top: r.top - origin.top, width: r.width, height: r.height });
      }
      setLayout({ boxes });
      // A backstop: if the card in focus isn't on the page yet, look again next frame, for a moment at most. A related
      // card that is missing is normal (it gets a stub), so only the focus card counts.
      if (!retryFrame && shouldRemeasure(boxes.has(wanted[0]!), performance.now() - startedAt)) {
        retryFrame = requestAnimationFrame(() => {
          retryFrame = 0;
          measure();
        });
      }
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
      cancelAnimationFrame(retryFrame);
      window.clearTimeout(settle);
      measureRef.current = null;
    };
    // Opening a strip shows and hides cards without adding or removing them, so it measures again by itself.
  }, [container, wanted, pinnedLane, strips, cells]);

  // Drawn where the cards now are before the first frame shows them, then faded in.
  useEffect(
    () =>
      onBoardTransitionEnd(() => {
        const measure = measureRef.current;
        if (measure) flushSync(measure);
        const ms = useAppearance.getState().panelAnimationMs;
        if (ms <= 0 || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
        svgRef.current?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: ms, easing: "ease-out" });
      }),
    [],
  );

  if (!focusId || edges.length === 0 || !layout.boxes.has(focusId)) return null;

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
    >
      {edges.map((edge) => {
        const from = layout.boxes.get(edge.blockerId);
        const to = layout.boxes.get(edge.blockedId);
        const color = edgeColor(edge.side, edge.depth);
        // A blocker that is Done no longer holds anything up: its line stays, but faint and dashed.
        const settled = byId.get(edge.blockerId)?.status === "done";
        const style = { opacity: settled ? opacity * 0.6 : opacity };
        const key = `${edge.blockerId}>${edge.blockedId}`;
        if (from && to) {
          if (sameBox(from, to)) return null;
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
        const box = shownId ? layout.boxes.get(shownId) : undefined;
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

/**
 * What a line to a task ends on: its card, or the face of the strip its card is in. That card is mounted and not drawn,
 * or isn't there at all when its cell is collapsed to its first few or it is in a finished epic's folded card. Null when the board shows neither.
 */
function shownEnd(
  root: HTMLElement,
  taskId: string,
  strips: ReadonlyArray<TaskStatus>,
  cell: CellPlace | undefined,
): Element | null {
  const card = root.querySelector(`[data-task-card="${CSS.escape(taskId)}"]`);
  if (card && card.getClientRects().length > 0) return card;
  if (card) return card.closest("[data-board-cell]")?.querySelector("[data-strip-face]") ?? null;
  if (!cell || !strips.includes(cell.status)) return null;
  return root.querySelector(`[data-strip-face="${CSS.escape(cellKey(cell.rowId, cell.status))}"]`);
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
