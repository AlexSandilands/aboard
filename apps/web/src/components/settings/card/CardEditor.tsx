import {
  DndContext,
  type DragStartEvent,
  MouseSensor,
  TouchSensor,
  useDraggable,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { MoveHorizontalIcon, PlusIcon, SeparatorVerticalIcon, XIcon } from "lucide-react";
import {
  createContext,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  addSpace,
  type CardArea,
  type CardItem,
  type CardLayout,
  cardPart,
  type CardStep,
  isLocked,
  isOff,
  isSpace,
  isWide,
  lineInUse,
  linesOf,
  NEW_SPACE,
  placeItem,
  placeOf,
  putBack,
  setWide,
  stepItem,
  takeOff,
  targetOf,
} from "~/components/board/cardLayout.logic";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import {
  inBox,
  itemAfter,
  nearestPlace,
  onCard,
  type Place,
  placesWithout,
  placeWords,
  sameSpot,
  type Spot,
} from "./cardEditor.logic";
import { drawEverything, drawPrAction, EVERYTHING_TITLE } from "./exampleCard";

/** What is dragged, how it is held, and where it would land. */
interface Drag {
  item: CardItem;
  spot: Spot;
  /** The width it had, for a part that is as wide as its line. */
  width: number;
  /** Where on it the pointer took hold. */
  holdX: number;
  holdY: number;
  places: Place[];
  /** Lines keep the height they had until the drop, so what the pointer is aiming at doesn't move away. */
  heights: ReadonlyMap<string, number>;
}

interface CardEditorContext {
  layout: CardLayout;
  setLayout: (layout: CardLayout) => void;
  selected: CardItem | null;
  select: (item: CardItem | null) => void;
  /** The item the arrow keys move. */
  lifted: CardItem | null;
  /** Lifts an item, or with null puts it down; `restore` puts it back where it was lifted. */
  lift: (item: CardItem | null, restore?: boolean) => void;
  drag: Drag | null;
  /** Says something to a screen reader. */
  say: (text: string) => void;
  /** Focuses an item once it is drawn where it is now: on the card, or in the box under it. */
  focusItem: (item: CardItem) => void;
  /** Takes an item off the card. The focus goes to it in the box, or it would go with it. */
  remove: (item: CardItem) => void;
  /** Whether a click is the end of a drag, rather than one of its own. */
  endsDrag: () => boolean;
  cardRef: RefObject<HTMLDivElement | null>;
  trayRef: RefObject<HTMLDivElement | null>;
}

const EditorContext = createContext<CardEditorContext | null>(null);
function useCardEditor(): CardEditorContext {
  const editor = use(EditorContext);
  if (!editor) throw new Error("Outside the card editor");
  return editor;
}

const nameOf = (item: CardItem): string => (isSpace(item) ? "Space" : cardPart(item).name);

function whenOf(item: CardItem, wide: boolean): string {
  if (!isSpace(item)) return cardPart(item).when;
  return wide ? "Fills the line, so what follows sits at the right edge." : "Keeps parts or lines apart.";
}

/** An item as the editor draws it: a part with example data, or a space, which has to be seen here. */
function Example({ item, wide }: { item: CardItem; wide: boolean }): ReactNode {
  if (!isSpace(item)) return drawEverything(item);
  return (
    <span className="card-editor-space flex h-4 min-w-6 flex-1 items-center justify-center rounded-sm text-2xs text-muted-foreground">
      {wide ? (
        <MoveHorizontalIcon className="size-3.5" />
      ) : (
        <span className="hidden px-3 in-data-alone:inline">Space</span>
      )}
    </span>
  );
}

const itemSelector = (item: CardItem) => `[data-item="${item}"]`;
const itemElements = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>("[data-item]")];

/** The lines and the gaps between them as they are drawn, from the card's top edge. */
function drawnPlaces(card: HTMLElement): Place[] {
  const { top } = card.getBoundingClientRect();
  return [...card.querySelectorAll<HTMLElement>("[data-line],[data-gap]")].map((element) => {
    const box = element.getBoundingClientRect();
    const at = { top: box.top - top, bottom: box.bottom - top };
    const { gap, area, line } = element.dataset;
    return gap === undefined ? { ...at, area: area as CardArea, line: Number(line) } : { ...at, newLine: Number(gap) };
  });
}

/** Where the pointer means. Reads the page, as parts have any width and lines may wrap. */
function spotAt(card: HTMLElement, tray: HTMLElement | null, x: number, y: number, drag: Drag): Spot {
  if (tray && inBox(tray.getBoundingClientRect(), x, y)) return isLocked(drag.item) ? null : "off";
  const box = card.getBoundingClientRect();
  if (!inBox(box, x, y, 22)) return null;
  const place = nearestPlace(drag.places, y - box.top);
  if (!place) return null;
  if ("newLine" in place) return { area: "middle", newLine: place.newLine };
  const { area, line } = place;
  const element = card.querySelector<HTMLElement>(`[data-area="${area}"][data-line="${line}"]`);
  if (!element) return null;
  // The line may have moved to make room above it since the drag began.
  const lineBox = element.getBoundingClientRect();
  const inLine = lineBox.top + Math.min(Math.max(y - box.top - place.top, 0), Math.max(lineBox.height - 1, 0));
  const ghost = element.querySelector("[data-ghost]")?.getBoundingClientRect();
  // Over its own ghost it stays, or making room for the ghost would move the spot away again.
  if (ghost && inBox(ghost, x, inLine)) return drag.spot;
  // Merge and Fix of pull requests that are off can't be moved, but have a place among the others.
  const items = [...element.querySelectorAll<HTMLElement>("[data-item],[data-stays]")]
    .map((el) => ({ id: (el.dataset.item ?? el.dataset.stays) as CardItem, box: el.getBoundingClientRect() }))
    .filter(({ id }) => id !== drag.item);
  return { area, line, before: itemAfter(items, x, inLine) };
}

const lineKey = (area: CardArea, line: number) => `${area}${line}`;

const drawnHeights = (card: HTMLElement): Map<string, number> =>
  new Map(
    [...card.querySelectorAll<HTMLElement>("[data-line]")].map((line) => [
      lineKey(line.dataset.area as CardArea, Number(line.dataset.line)),
      line.offsetHeight,
    ]),
  );

const ARROWS: Readonly<Record<string, CardStep>> = {
  ArrowLeft: "left",
  ArrowRight: "right",
  ArrowUp: "up",
  ArrowDown: "down",
};

/** The editor says what happened itself, with the parts' names. */
const SILENT = {
  announcements: {
    onDragStart: () => undefined,
    onDragOver: () => undefined,
    onDragEnd: () => undefined,
    onDragCancel: () => undefined,
  },
};

/** How near the edge of the scrolling page a dragged part scrolls it (px), and the most it does so each frame. */
const EDGE = 48;
const MAX_SCROLL = 10;

/**
 * An example card whose parts are dragged to where they belong, or off the card into the box under it. Every change is
 * the caller's to save at once; nothing here is a draft.
 */
export function CardEditor({ layout, setLayout }: { layout: CardLayout; setLayout: (layout: CardLayout) => void }) {
  const [selected, select] = useState<CardItem | null>(null);
  const [lifted, setLifted] = useState<{ item: CardItem; from: CardLayout } | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [said, say] = useState("");
  const cardRef = useRef<HTMLDivElement>(null);
  const trayRef = useRef<HTMLDivElement>(null);
  const carriedRef = useRef<HTMLDivElement>(null);
  const pointer = useRef({ x: 0, y: 0 });
  // The drag as the pointer events see it, which come faster than renders.
  const held = useRef<Drag | null>(null);
  const triedSpots = useRef<Spot[]>([]);
  // From a drag's start until the button or finger is up: the click that comes with that isn't one. A drag dropped with
  // Escape ends before it, so the end of the drag is too early.
  const clickEndsDrag = useRef(false);
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 4 } }),
    // A press lifts a part, so a swipe still scrolls the page.
    useSensor(TouchSensor, { activationConstraint: { delay: 160, tolerance: 6 } }),
  );

  // Focused as soon as the change that moved or added it is drawn, so the next key finds it.
  const toFocus = useRef<CardItem | null>(null);
  const focusNow = () => {
    const item = toFocus.current;
    toFocus.current = null;
    if (!item) return;
    const onCardNow = cardRef.current?.querySelector<HTMLElement>(itemSelector(item));
    if (onCardNow) onCardNow.focus();
    else {
      const inTray = isSpace(item) ? NEW_SPACE : item;
      const button = trayRef.current?.querySelector<HTMLElement>(`[data-tray-item="${inTray}"]`);
      button?.focus({ preventScroll: true });
    }
  };
  useLayoutEffect(focusNow);
  const focusItem = (item: CardItem) => {
    toFocus.current = item;
    // A change that changed nothing isn't drawn.
    requestAnimationFrame(focusNow);
  };

  const lift = (item: CardItem | null, restore = false) => {
    if (restore && lifted) {
      setLayout(lifted.from);
      focusItem(lifted.item);
    }
    setLifted(item ? { item, from: layout } : null);
  };

  const remove = (item: CardItem) => {
    setLayout(takeOff(layout, item));
    select(null);
    setLifted(null);
    say(`${nameOf(item)} is off the card`);
    focusItem(item);
  };

  /** Moves the carried part to the pointer, and its ghost to where that would land it. */
  const follow = useRef(() => {});
  useLayoutEffect(() => {
    follow.current = () => {
      const now = held.current;
      const card = cardRef.current;
      if (!now || !card) return;
      const { x, y } = pointer.current;
      if (carriedRef.current) {
        carriedRef.current.style.transform = `translate(${x - now.holdX}px, ${y - now.holdY}px)`;
      }
      const spot = spotAt(card, trayRef.current, x, y, now);
      if (sameSpot(spot, now.spot)) return;
      held.current = { ...now, spot };
      setDrag(held.current);
    };
  });

  useEffect(() => {
    const moved = () => {
      triedSpots.current = [];
      follow.current();
    };
    const track = (event: globalThis.MouseEvent | globalThis.TouchEvent) => {
      const at = "touches" in event ? event.touches[0] : event;
      if (at) pointer.current = { x: at.clientX, y: at.clientY };
      moved();
    };
    const events = ["mousedown", "mousemove", "touchstart", "touchmove"] as const;
    for (const type of events) window.addEventListener(type, track, { capture: true, passive: true });
    window.addEventListener("scroll", moved, { capture: true, passive: true });
    return () => {
      for (const type of events) window.removeEventListener(type, track, { capture: true });
      window.removeEventListener("scroll", moved, { capture: true });
    };
  }, []);

  // Making room for the ghost can move what is under the pointer: look again before it is painted, until a spot comes
  // back that was tried since the pointer last moved.
  useLayoutEffect(() => {
    if (!drag) return;
    if (triedSpots.current.some((spot) => sameSpot(spot, drag.spot))) return;
    triedSpots.current.push(drag.spot);
    follow.current();
  }, [drag]);

  const dragging = drag !== null;
  useEffect(() => {
    if (!dragging) return;
    // Escape drops the drag, and must not also close Settings. dnd-kit doesn't hear it through the Settings window, and
    // what it reports at the end of a drag that was dropped is ignored.
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      held.current = null;
      setDrag(null);
    };
    window.addEventListener("keydown", onEscape, { capture: true });
    // dnd-kit's own scrolling goes by the part's old element, which stays behind.
    const area = cardRef.current?.closest<HTMLElement>("[data-settings-scroller]");
    let frame = 0;
    const scroll = () => {
      if (area) {
        const { top, bottom } = area.getBoundingClientRect();
        const { y } = pointer.current;
        const past = Math.min(y - top - EDGE, 0) + Math.max(y - bottom + EDGE, 0);
        if (past) area.scrollBy(0, Math.max(-MAX_SCROLL, Math.min(MAX_SCROLL, past / 4)));
      }
      frame = requestAnimationFrame(scroll);
    };
    frame = requestAnimationFrame(scroll);
    return () => {
      window.removeEventListener("keydown", onEscape, { capture: true });
      cancelAnimationFrame(frame);
    };
  }, [dragging]);

  const onDragStart = ({ active, activatorEvent }: DragStartEvent) => {
    const card = cardRef.current;
    if (!card) return;
    const item = active.id as CardItem;
    const { x, y } = pointer.current;
    const box = card.querySelector(itemSelector(item))?.getBoundingClientRect();
    // Under a finger the part would be out of sight, so it rides above it.
    const touch = "touches" in activatorEvent;
    held.current = {
      item,
      spot: item === NEW_SPACE ? null : targetOf(layout, item),
      width: box ? Math.min(box.width, 280) : 0,
      holdX: box ? Math.min(Math.max(x - box.left, 6), 120) : 14,
      holdY: touch ? 40 : box ? y - box.top : 12,
      places: placesWithout(drawnPlaces(card), layout, item),
      heights: drawnHeights(card),
    };
    triedSpots.current = [];
    clickEndsDrag.current = true;
    const released = new AbortController();
    for (const type of ["mouseup", "touchend", "touchcancel"] as const) {
      const onRelease = () => {
        released.abort();
        setTimeout(() => {
          clickEndsDrag.current = false;
        }, 0);
      };
      window.addEventListener(type, onRelease, { capture: true, signal: released.signal });
    }
    setDrag(held.current);
    setLifted(null);
    if (item !== NEW_SPACE) select(item);
  };

  const stopDrag = () => {
    held.current = null;
    setDrag(null);
  };

  const onDragEnd = () => {
    const done = held.current;
    stopDrag();
    if (!done?.spot) return;
    const { item, spot } = done;
    if (spot === "off") {
      select(null);
      if (item === NEW_SPACE) return;
      setLayout(takeOff(layout, item));
      say(`${nameOf(item)} is off the card`);
    } else if (item === NEW_SPACE) {
      const added = addSpace(layout, spot);
      setLayout(added.layout);
      select(added.space);
    } else {
      setLayout(placeItem(layout, item, spot));
      select(item);
    }
  };

  return (
    <EditorContext
      // oxlint-disable-next-line react/jsx-no-constructed-context-values -- this renders only when something in it changed
      value={{
        layout,
        setLayout,
        selected,
        select,
        lifted: lifted?.item ?? null,
        lift,
        drag,
        say,
        focusItem,
        remove,
        endsDrag: () => clickEndsDrag.current,
        cardRef,
        trayRef,
      }}
    >
      {/* layoutShiftCompensation would scroll the page when a part leaves its line. */}
      <DndContext
        sensors={sensors}
        accessibility={SILENT}
        autoScroll={{ enabled: false, layoutShiftCompensation: false }}
        onDragStart={onDragStart}
        onDragEnd={onDragEnd}
        onDragCancel={stopDrag}
      >
        <div className={cn("flex flex-col gap-3 [overflow-anchor:none]", drag && "**:cursor-grabbing!")}>
          <EditedCard />
          <SelectedBar />
          <Tray />
        </div>
      </DndContext>
      {drag
        ? createPortal(
            <div
              ref={carriedRef}
              data-carried
              data-alone={isSpace(drag.item) || undefined}
              className="pointer-events-none fixed top-0 left-0 z-60 flex h-7 items-center rounded-md bg-popover px-1.5 text-xs text-popover-foreground shadow-lg ring-1 ring-border"
              style={drag.item === "progress" && drag.width ? { width: drag.width } : undefined}
            >
              <Example item={drag.item} wide={isWide(layout, drag.item)} />
            </div>,
            document.body,
          )
        : null}
      <p className="sr-only" role="status">
        {said}
      </p>
    </EditorContext>
  );
}

/** Where the dragged part will land, drawn as the part itself. */
function Ghost({ item, wide = false, alone = false }: { item: CardItem; wide?: boolean; alone?: boolean }) {
  return (
    <div
      data-ghost={item}
      data-alone={alone || undefined}
      aria-hidden
      className={cn(
        "flex h-6 max-w-full min-w-0 items-center rounded-md bg-primary/12 px-1 text-xs outline-1 -outline-offset-1 outline-primary/70 outline-dashed",
        wide && "min-w-9 flex-1",
      )}
    >
      <span className="flex min-w-0 flex-1 items-center opacity-55">
        <Example item={item} wide={wide} />
      </span>
    </div>
  );
}

const Gap = ({ at }: { at: number }) => <div data-gap={at} className="h-2.5" />;

/** The example card. Every part is on it at once and its lines wrap, so each one can be reached. */
function EditedCard() {
  const { layout, drag, cardRef } = useCardEditor();
  const spot = drag?.spot;
  const newLine = onCard(spot) && "newLine" in spot ? spot.newLine : null;
  const ghostLine = (at: number) =>
    drag && newLine === at ? (
      <>
        <div className="flex min-h-6">
          <Ghost item={drag.item} wide={isWide(layout, drag.item)} alone />
        </div>
        <Gap at={at} />
      </>
    ) : null;
  // Lines are numbered as they will be without the dragged part. Its own element stays on the page: a touch ends when
  // the element it began on goes.
  const own = drag ? layout.middle.findIndex((items) => items.length === 1 && items[0] === drag.item) : -1;
  const middle = layout.middle.map((items, line) => {
    const key = lineKey("middle", line);
    const at = own >= 0 && line > own ? line - 1 : line;
    if (line === own) {
      const leftOpen = newLine !== at;
      return (
        <div key={key} className={cn(!leftOpen && "absolute")}>
          <div data-gap={leftOpen ? at : undefined} className="pointer-events-none opacity-0">
            <EditedLine area="middle" line={line} numbered={null} />
          </div>
          {leftOpen ? <Gap at={at} /> : null}
        </div>
      );
    }
    return (
      <div key={key}>
        <EditedLine area="middle" line={line} numbered={at} />
        {lineInUse(layout, items) ? <Gap at={at + 1} /> : null}
        {ghostLine(at + 1)}
      </div>
    );
  });
  return (
    <div
      ref={cardRef}
      data-card-editor
      className={cn(
        "relative w-full rounded-xl border border-border bg-background px-3.5 py-3 text-left shadow-sm select-none",
        onCard(spot) && "ring-1 ring-primary/40",
      )}
    >
      <EditedLine area="top" line={0} numbered={0} />
      <p className="mt-1.5 text-sm font-medium text-foreground/90" title="The title is always here">
        {EVERYTHING_TITLE}
      </p>
      <Gap at={0} />
      {ghostLine(0)}
      {middle}
      <EditedLine area="bottom" line={0} numbered={0} />
    </div>
  );
}

/** `numbered` is its number without the dragged part, or null for the line that part is alone on. */
function EditedLine({ area, line, numbered }: { area: CardArea; line: number; numbered: number | null }) {
  const { layout, drag } = useCardEditor();
  const items = linesOf(layout).find((l) => l.area === area && l.line === line)?.items ?? [];
  const spot = drag?.spot;
  const here = onCard(spot) && "line" in spot && spot.area === area && spot.line === numbered ? spot : null;
  const shown = items.filter((item) => !isOff(layout, item));
  const prsOff = items.includes("prs") && isOff(layout, "prs");
  const empty = !here && !prsOff && shown.every((item) => item === drag?.item);
  const ghost = here && drag ? <Ghost key="ghost" item={drag.item} wide={isWide(layout, drag.item)} /> : null;

  // A space that fills the line makes a group with what follows it, so they wrap together and stay at the right edge.
  // The groups go by the layout, not by the drag, as the dragged part has to keep its element.
  const groups: Array<{ key: string; loose: boolean; nodes: ReactNode[] }> = [{ key: "first", loose: true, nodes: [] }];
  const put = (node: ReactNode) => groups.at(-1)!.nodes.push(node);
  for (const item of items) {
    if (ghost && here?.before === item) put(ghost);
    if (isWide(layout, item)) groups.push({ key: item, loose: item === drag?.item, nodes: [] });
    if (item === "prs" && prsOff) {
      put(
        <span
          key={item}
          data-stays={item}
          className="flex h-6 items-center px-1"
          title="Fix stays on the card, and Merge where you show it"
        >
          {drawPrAction()}
        </span>,
      );
    } else if (!isOff(layout, item)) put(<EditedItem key={item} item={item} alone={shown.length === 1} />);
  }
  if (ghost && !(here?.before && items.includes(here.before))) put(ghost);

  const place = numbered === null ? {} : { "data-area": area, "data-line": numbered };
  // A line whose parts are all off keeps them, and takes no room.
  if (area === "middle" && !lineInUse(layout, items) && !here) return <div {...place} />;
  return (
    <div
      {...place}
      style={{ minHeight: drag?.heights.get(lineKey(area, line)) }}
      className={cn(
        "flex min-h-6 flex-wrap content-start items-center gap-1 rounded-md",
        empty && "border border-dashed border-border",
      )}
    >
      {groups.map(({ key, loose, nodes }) => (
        <div
          key={key}
          className={loose ? "contents" : "flex max-w-full min-w-0 flex-1 basis-auto flex-wrap items-center gap-1"}
        >
          {nodes}
        </div>
      ))}
      {empty ? <span className="px-2 text-2xs leading-6 text-muted-foreground">Nothing on this line</span> : null}
    </div>
  );
}

function EditedItem({ item, alone }: { item: CardItem; alone: boolean }) {
  const editor = useCardEditor();
  const { layout, setLayout, select, lift, say, focusItem, remove, endsDrag, cardRef } = editor;
  const { setNodeRef, listeners } = useDraggable({ id: item });
  const elementRef = useRef<HTMLDivElement | null>(null);
  // Not dnd-kit's own flag, which comes a render before the lines hold their height.
  const isDragged = editor.drag?.item === item;
  const lifted = editor.lifted === item;
  const wide = isWide(layout, item);
  const locked = isLocked(item);
  const name = nameOf(item);

  // Lifted and on another line now, it is a new element: focus it before the next key arrives.
  const startsLifted = useRef(lifted);
  useLayoutEffect(() => {
    if (startsLifted.current) elementRef.current?.focus();
  }, []);

  const stretch = () => {
    if (!isSpace(item)) return;
    setLayout(setWide(layout, item, !wide));
    say(wide ? "The space is small" : "The space fills the line");
    // It is in another group of its line now, so it is a new element.
    focusItem(item);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = ARROWS[event.key];
    if (event.key === "Enter" && isSpace(item) && !lifted) stretch();
    else if (event.key === " " || event.key === "Enter") {
      lift(lifted ? null : item);
      say(lifted ? `${name} dropped` : `${name} lifted. Arrow keys move it, Space drops it, Escape puts it back.`);
    } else if (event.key === "Escape" && lifted) {
      lift(null, true);
      say(`${name} is back where it was`);
    } else if ((event.key === "Delete" || event.key === "Backspace") && !locked) {
      const all = cardRef.current ? itemElements(cardRef.current) : [];
      const at = all.indexOf(event.currentTarget);
      const next = (all[at + 1] ?? all[at - 1])?.dataset.item as CardItem | undefined;
      remove(item);
      if (next) focusItem(next);
    } else if (step && lifted) {
      const moved = stepItem(layout, item, step);
      setLayout(moved);
      focusItem(item);
      say(placeWords(moved, item));
    } else return;
    // Not for Settings, which an Escape closes, nor for the page, which arrows and Space scroll.
    event.preventDefault();
  };

  return (
    <div
      ref={(node) => {
        elementRef.current = node;
        setNodeRef(node);
      }}
      data-item={item}
      data-alone={alone || undefined}
      role="button"
      tabIndex={0}
      title={isSpace(item) ? (wide ? "Click to make it small" : "Click to fill the line") : undefined}
      aria-label={`${name}${locked ? ", always on" : ""}${wide ? ", fills the line" : ""}`}
      aria-roledescription="movable part"
      aria-pressed={editor.selected === item}
      {...listeners}
      onKeyDown={onKeyDown}
      onClick={() => {
        if (endsDrag()) return;
        select(item);
        stretch();
      }}
      onFocus={() => {
        if (!editor.drag) select(item);
      }}
      onBlur={() => {
        // A move draws it anew elsewhere, which takes the focus off it for a moment.
        if (!lifted) return;
        setTimeout(() => {
          if (!cardRef.current?.querySelector(itemSelector(item))?.matches(":focus")) lift(null);
        }, 60);
      }}
      className={cn(
        "group/item relative flex h-6 max-w-full min-w-0 cursor-grab touch-manipulation items-center rounded-md px-1 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring",
        wide && "min-w-9 flex-1",
        editor.selected === item && "bg-accent ring-1 ring-ring/50",
        lifted && "bg-primary/12 ring-2 ring-primary",
        isDragged && "pointer-events-none absolute opacity-0",
      )}
    >
      {/* The star shows on hover on a real card; here every part shows. */}
      <span className="pointer-events-none flex min-w-0 flex-1 items-center text-xs **:opacity-100!">
        <Example item={item} wide={wide} />
      </span>
      {locked || editor.drag ? null : (
        <button
          type="button"
          // Delete does the same from the keyboard.
          tabIndex={-1}
          aria-label={`Take ${name} off the card`}
          onMouseDown={(event) => event.stopPropagation()}
          onTouchStart={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            remove(item);
          }}
          className="absolute -end-1.5 -top-1.5 z-5 hidden size-4 cursor-pointer items-center justify-center rounded-full bg-foreground text-background shadow-sm group-hover/item:flex pointer-coarse:hidden!"
        >
          <XIcon className="size-2.5" strokeWidth={3} />
        </button>
      )}
    </div>
  );
}

/** What is selected on the card, when it shows, and what can be done with it: the way in for touch. */
function SelectedBar() {
  const { layout, setLayout, selected, remove } = useCardEditor();
  const item = selected && placeOf(layout, selected) && !isOff(layout, selected) ? selected : null;
  if (!item) {
    return (
      <p className="min-h-9 text-xs text-muted-foreground">
        <span className="pointer-coarse:hidden">
          Drag a part to move it, or take it off with its ×. Click a space to fill the line.
        </span>
        <span className="hidden pointer-coarse:inline">
          Hold a part to drag it, or tap it to take it off. Tap a space to fill the line.
        </span>{" "}
        This card has every part at once; on the board one shows only when the task has it.
      </p>
    );
  }
  const wide = isWide(layout, item);
  return (
    <div className="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
      <p className="min-w-40 flex-1 text-muted-foreground">
        <span className="font-medium text-foreground">{nameOf(item)}</span> {whenOf(item, wide)}
      </p>
      {isSpace(item) ? (
        <Button size="xs" variant="outline" onClick={() => setLayout(setWide(layout, item, !wide))}>
          <MoveHorizontalIcon />
          {wide ? "Make it small" : "Fill the line"}
        </Button>
      ) : null}
      {isLocked(item) ? null : (
        <Button size="xs" variant="outline" onClick={() => remove(item)}>
          Take off
        </Button>
      )}
    </div>
  );
}

/** The box under the card: a space, always, and the parts that are off. */
function Tray() {
  const { layout, drag, trayRef } = useCardEditor();
  const over = drag?.spot === "off";
  const fromCard = drag && drag.item !== NEW_SPACE && !isOff(layout, drag.item) ? drag.item : null;
  return (
    <div
      ref={trayRef}
      data-card-tray
      className={cn("rounded-xl border border-dashed p-3", over ? "border-primary bg-primary/6" : "border-border")}
    >
      <p className="mb-2 text-xs font-medium text-foreground/80">Drag onto the card</p>
      <div className="flex min-h-7 flex-wrap items-center gap-1.5">
        <TrayItem item={NEW_SPACE} />
        {layout.hidden.map((part) => (
          <TrayItem key={part} item={part} />
        ))}
        {over && fromCard && !isSpace(fromCard) ? (
          <Ghost item={fromCard} />
        ) : fromCard && isLocked(fromCard) ? (
          <span className="text-xs text-muted-foreground">{nameOf(fromCard)} is always on the card.</span>
        ) : layout.hidden.length === 0 ? (
          <span className="text-xs text-muted-foreground">
            Every part is on the card. Drag one here to take it off.
          </span>
        ) : null}
      </div>
    </div>
  );
}

function TrayItem({ item }: { item: CardItem }) {
  const { layout, setLayout, select, say, focusItem, endsDrag } = useCardEditor();
  const { setNodeRef, listeners, isDragging } = useDraggable({ id: item });
  const name = nameOf(item);
  const put = () => {
    if (endsDrag()) return;
    if (isSpace(item)) {
      const added = addSpace(layout);
      setLayout(added.layout);
      select(added.space);
      focusItem(added.space);
      say("Added a space");
      return;
    }
    setLayout(putBack(layout, item));
    select(item);
    focusItem(item);
    say(`${name} is on the card`);
  };
  return (
    <button
      ref={setNodeRef}
      type="button"
      data-tray-item={item}
      {...listeners}
      title={whenOf(item, false)}
      aria-label={isSpace(item) ? "Add a space to the card" : `Put ${name} back on the card`}
      onClick={put}
      className={cn(
        "inline-flex h-7 cursor-grab touch-manipulation items-center gap-1 rounded-md border border-border/60 bg-card px-2 text-xs font-medium text-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:h-9",
        isSpace(item) && "border-dashed border-border",
        isDragging && !isSpace(item) && "opacity-30",
      )}
    >
      {isSpace(item) ? (
        <SeparatorVerticalIcon className="size-3.5 text-muted-foreground" />
      ) : (
        <PlusIcon className="size-3 text-muted-foreground" />
      )}
      {name}
    </button>
  );
}
