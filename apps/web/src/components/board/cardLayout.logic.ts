// What a task card shows and where: its parts, the lines they are on, and the moves the editor in Settings › Appearance
// makes. The card (TaskCard) and the editor both draw from this.

/** On a full line `text` gets narrower first, then a `chip` goes as a whole, then a text does. `keep` keeps its width. */
type PartKind = "chip" | "text" | "keep";

interface CardPartDef {
  name: string;
  /** When it shows, in the editor. */
  when: string;
  kind: PartKind;
  /** Always on: it can move, but not leave the card. */
  locked?: boolean;
}

export const CARD_PARTS = {
  number: { name: "Number", when: "Always on, with the machine it runs on.", kind: "keep", locked: true },
  ticket: { name: "Ticket", when: "Shows when a ticket is linked.", kind: "chip" },
  project: { name: "Project", when: "Shows in the priority lane, where projects mix.", kind: "text" },
  manual: { name: "Manual", when: "Shows on a to-do for a person.", kind: "chip" },
  resolution: { name: "Closed as", when: "Shows on a task closed without being done here.", kind: "chip" },
  branch: { name: "On branch", when: "Shows when its code is on a branch that isn't on main yet.", kind: "chip" },
  review: { name: "Local review", when: "Shows once a local review has started.", kind: "chip" },
  sail: { name: "Sail", when: "Shows while a Sail run is working on it.", kind: "chip" },
  archived: { name: "Archived", when: "Always on, for an archived or moved task.", kind: "text", locked: true },
  import: {
    name: "Importing",
    when: "Always on, while the task is filled in from its ticket.",
    kind: "text",
    locked: true,
  },
  screenshots: { name: "Screenshots", when: "Shows in Review, when the change came with some.", kind: "chip" },
  blocked: { name: "Blocked", when: "Always on, while another task has to finish first.", kind: "keep", locked: true },
  attention: { name: "Needs you", when: "Always on, when the task needs you.", kind: "keep", locked: true },
  due: { name: "Due date", when: "Shows when a date is set, until the task is done.", kind: "chip" },
  time: { name: "Last change", when: "Shows on every task.", kind: "chip" },
  star: { name: "Priority star", when: "Shows when you point at a card, and stays on a priority one.", kind: "chip" },
  archive: { name: "Archive button", when: "Shows on a done task.", kind: "chip" },
  labels: { name: "Labels", when: "Shows when the task has labels, up to three.", kind: "text" },
  machine: { name: "Machine", when: "Shows while it waits for a machine, or moves to one.", kind: "text" },
  progress: { name: "Progress", when: "Shows once there is a plan, with the current step.", kind: "text" },
  prs: {
    name: "Pull requests",
    when: "Shows when one is linked. Fix stays when you take it off, and so does Merge if cards show it.",
    kind: "text",
  },
  thread: { name: "Thread or session", when: "Shows when an agent has worked on it.", kind: "chip" },
  automation: {
    name: "Sail and merging",
    when: "Shows when Sail starts a task or it merges by itself, and on others when you point at the card.",
    kind: "chip",
  },
  handoff: { name: "Hand-off button", when: "Shows on a task an agent can take.", kind: "chip" },
} as const satisfies Record<string, CardPartDef>;

export type CardPart = keyof typeof CARD_PARTS;
/** Empty room. A card can have any number of them, so each has an id of its own. */
export type CardSpace = `space-${number}`;
export type CardItem = CardPart | CardSpace;
export type CardArea = "top" | "middle" | "bottom";

export interface CardLayout {
  /** The line above the title. */
  top: CardItem[];
  /** The lines under it. None is empty. */
  middle: CardItem[][];
  bottom: CardItem[];
  /** Parts taken off. They keep their place in the lines, for when they come back. */
  hidden: CardPart[];
  /** Spaces that fill what is left of their line, so what follows sits at its right edge. */
  wide: CardSpace[];
}

/** Into a line, before one of its items or at its end; or on a line of its own, between the others under the title. */
export type CardTarget =
  | { area: CardArea; line: number; before: CardItem | null }
  | { area: "middle"; newLine: number };

const PART_IDS = Object.keys(CARD_PARTS) as CardPart[];

/**
 * The line each part is on by default (under the title they are counted), with the two spaces between them, in the
 * order a line shows them: a part that isn't in here doesn't compile.
 */
const STANDARD_LINES: Record<CardPart | "space-1" | "space-2", "top" | 0 | 1 | 2 | "bottom"> = {
  number: "top",
  ticket: "top",
  project: "top",
  manual: "top",
  resolution: "top",
  branch: "top",
  review: "top",
  sail: "top",
  archived: "top",
  import: "top",
  screenshots: "top",
  blocked: "top",
  attention: "top",
  due: "top",
  "space-1": "top",
  time: "top",
  star: "top",
  archive: "top",
  labels: 0,
  machine: 1,
  progress: 2,
  prs: "bottom",
  thread: "bottom",
  "space-2": "bottom",
  automation: "bottom",
  handoff: "bottom",
};
const standardLine = (line: "top" | 0 | 1 | 2 | "bottom") =>
  (Object.keys(STANDARD_LINES) as Array<keyof typeof STANDARD_LINES>).filter((item) => STANDARD_LINES[item] === line);

export const DEFAULT_CARD_LAYOUT: CardLayout = {
  top: standardLine("top"),
  middle: [standardLine(0), standardLine(1), standardLine(2)],
  bottom: standardLine("bottom"),
  hidden: [],
  wide: ["space-1", "space-2"],
};

/** The space in the editor's box of parts: dragging it onto the card makes a new one. */
export const NEW_SPACE: CardSpace = "space-0";
export const isSpace = (item: CardItem): item is CardSpace => item.startsWith("space-");
export const cardPart = (part: CardPart): CardPartDef => CARD_PARTS[part];
export const isLocked = (item: CardItem): boolean => !isSpace(item) && cardPart(item).locked === true;
export const isWide = (layout: CardLayout, item: CardItem): boolean => isSpace(item) && layout.wide.includes(item);
export const isOff = (layout: CardLayout, item: CardItem): boolean => !isSpace(item) && layout.hidden.includes(item);

export interface CardLine {
  area: CardArea;
  /** Among the lines of its area. */
  line: number;
  items: CardItem[];
}

export const linesOf = (layout: CardLayout): CardLine[] => [
  { area: "top", line: 0, items: layout.top },
  ...layout.middle.map((items, line): CardLine => ({ area: "middle", line, items })),
  { area: "bottom", line: 0, items: layout.bottom },
];

export function placeOf(layout: CardLayout, item: CardItem): (CardLine & { index: number }) | null {
  const line = linesOf(layout).find((l) => l.items.includes(item));
  return line ? { ...line, index: line.items.indexOf(item) } : null;
}

/** Whether an item takes a place on its line. The pull requests always do, as their Merge and Fix stay when they are off. */
export const hasSpot = (layout: CardLayout, item: CardItem): boolean => item === "prs" || !isOff(layout, item);

/** Whether a line has something on it in the editor. */
export const lineInUse = (layout: CardLayout, items: readonly CardItem[]): boolean =>
  items.some((item) => hasSpot(layout, item));

const itemsAt = (layout: CardLayout, area: CardArea, line: number): CardItem[] =>
  (area === "middle" ? layout.middle[line] : layout[area]) ?? [];

/** The same card. Two spaces of one kind are the same, whichever was made first. */
export function sameCardLayout(a: CardLayout, b: CardLayout): boolean {
  const print = (l: CardLayout) =>
    JSON.stringify([
      linesOf(l).map(({ items }) => items.map((item) => (isSpace(item) ? isWide(l, item) : item))),
      l.hidden.toSorted(),
    ]);
  return print(a) === print(b);
}

// ---- Changes

export const setWide = (layout: CardLayout, space: CardSpace, wide: boolean): CardLayout => ({
  ...layout,
  wide: [...layout.wide.filter((s) => s !== space), ...(wide ? [space] : [])],
});

/** The lines with the item in none of them, and no line under the title left empty by that. */
function withoutItem(layout: CardLayout, item: CardItem): CardLayout {
  const drop = (items: CardItem[]) => items.filter((i) => i !== item);
  return {
    ...layout,
    top: drop(layout.top),
    middle: layout.middle.map(drop).filter((items) => items.length > 0),
    bottom: drop(layout.bottom),
  };
}

/** Takes an item off the card. A part keeps its place for when it comes back; a space is gone. */
export function takeOff(layout: CardLayout, item: CardItem): CardLayout {
  if (isSpace(item)) return setWide(withoutItem(layout, item), item, false);
  if (isLocked(item) || isOff(layout, item)) return layout;
  return { ...layout, hidden: [...layout.hidden, item] };
}

export const putBack = (layout: CardLayout, part: CardPart): CardLayout => ({
  ...layout,
  hidden: layout.hidden.filter((p) => p !== part),
});

/**
 * Puts an item somewhere, off its old place and shown if it was off. `target` counts the lines as they are without the
 * item, as the editor shows them while it is dragged.
 */
export function placeItem(layout: CardLayout, item: CardItem, target: CardTarget): CardLayout {
  const next = withoutItem(layout, item);
  if (!isSpace(item)) next.hidden = next.hidden.filter((p) => p !== item);
  if ("newLine" in target) return { ...next, middle: next.middle.toSpliced(target.newLine, 0, [item]) };
  const items = itemsAt(next, target.area, target.line);
  const at = target.before ? items.indexOf(target.before) : -1;
  const placed = items.toSpliced(at < 0 ? items.length : at, 0, item);
  if (target.area !== "middle") return { ...next, [target.area]: placed };
  return { ...next, middle: next.middle.with(target.line, placed) };
}

const nextSpace = (layout: CardLayout): CardSpace => {
  const used = linesOf(layout)
    .flatMap((l) => l.items)
    .filter(isSpace);
  return `space-${1 + Math.max(0, ...used.map((s) => Number(s.slice("space-".length))))}`;
};

/** A new small space at `target`, or on a line of its own above the bottom one. */
export function addSpace(layout: CardLayout, target?: CardTarget): { layout: CardLayout; space: CardSpace } {
  const space = nextSpace(layout);
  return { layout: placeItem(layout, space, target ?? { area: "middle", newLine: layout.middle.length }), space };
}

/** Where an item is now, as a target in the layout without it. Null when it isn't on the card. */
export function targetOf(layout: CardLayout, item: CardItem): CardTarget | null {
  const place = isOff(layout, item) ? null : placeOf(layout, item);
  if (!place) return null;
  if (place.area === "middle" && place.items.length === 1) return { area: "middle", newLine: place.line };
  return { area: place.area, line: place.line, before: place.items[place.index + 1] ?? null };
}

export type CardStep = "left" | "right" | "up" | "down";

/** One press of an arrow key: along the line, or up and down through the lines and the gaps between them. */
export function stepItem(layout: CardLayout, item: CardItem, dir: CardStep): CardLayout {
  const place = placeOf(layout, item);
  if (!place) return layout;
  const { area, line } = place;
  // Parts that are off aren't seen, so a press goes past them.
  const shown = place.items.filter((i) => hasSpot(layout, i));
  const at = shown.indexOf(item);
  if (dir === "left") return at > 0 ? placeItem(layout, item, { area, line, before: shown[at - 1]! }) : layout;
  if (dir === "right") {
    return at < shown.length - 1 ? placeItem(layout, item, { area, line, before: shown[at + 2] ?? null }) : layout;
  }
  const down = dir === "down";
  const ownLine = (newLine: number) => placeItem(layout, item, { area: "middle", newLine });
  if (area === "top") return down ? ownLine(0) : layout;
  if (area === "bottom") return down ? layout : ownLine(layout.middle.length);
  if (shown.length > 1) return ownLine(line + (down ? 1 : 0));
  // Alone on its line: it joins the next one, before the space that fills it, so it stays on the left.
  // Lines whose parts are all off aren't seen, so it goes past them.
  const by = down ? 1 : -1;
  let next = line + by;
  while (layout.middle[next] && !lineInUse(layout, layout.middle[next]!)) next += by;
  const to: { area: CardArea; line: number } =
    next < 0
      ? { area: "top", line: 0 }
      : next >= layout.middle.length
        ? { area: "bottom", line: 0 }
        : { area, line: next };
  const before = itemsAt(layout, to.area, to.line).find((i) => isWide(layout, i)) ?? null;
  // The line it leaves goes when nothing stays on it, and the ones under it move up.
  const gone = place.items.length === 1 && down && to.area === "middle";
  return placeItem(layout, item, { area: to.area, line: gone ? to.line - 1 : to.line, before });
}

// ---- What a card draws

export interface ShownLine {
  key: string;
  area: CardArea;
  /** Only room between two lines: a line with nothing but spaces. */
  blank: boolean;
  items: CardItem[];
}

/**
 * The lines a card has something to draw on. A small space goes when the part before it isn't showing, or nothing after
 * it is, so cards have no odd holes; one put first stays, as room at the start. A wide one stays while anything follows
 * it, so the right edge doesn't move. `shows` also says so for the pull requests taken off, as their Merge and Fix stay.
 */
export function shownLines(layout: CardLayout, shows: (part: CardPart) => boolean): ShownLine[] {
  const part = (item: CardItem) => !isSpace(item) && hasSpot(layout, item) && shows(item);
  const lines = linesOf(layout).map(({ area, line, items }) => {
    const onCard = items.filter((item) => hasSpot(layout, item));
    return {
      key: `${area}${line}`,
      area,
      blank: onCard.length > 0 && onCard.every(isSpace),
      items: onCard.filter((item, i) => {
        if (!isSpace(item)) return part(item);
        return isWide(layout, item) ? onCard.slice(i + 1).some(part) : hasPlace(onCard, i, isSpace, part);
      }),
    };
  });
  // The title, always there, is between the first line and the others.
  const [top, ...others] = lines;
  const kept = others.filter((line, i) =>
    line.blank
      ? hasPlace(
          others,
          i,
          (l) => l.blank,
          (l) => l.items.length > 0,
        )
      : line.items.length > 0,
  );
  return top && (top.blank || top.items.length > 0) ? [top, ...kept] : kept;
}

function hasPlace<T>(all: T[], at: number, room: (x: T) => boolean, shows: (x: T) => boolean): boolean {
  const before = all.slice(0, at).findLast((x) => !room(x));
  return (before === undefined || shows(before)) && all.slice(at + 1).some((x) => !room(x) && shows(x));
}

export interface LineBox {
  kind: PartKind | "fill";
  items: CardItem[];
  /** How it takes the room left on the line: a text from its narrowest up to all of it, and a filling space the rest. */
  grow: number;
  /** How it gives up room once every text is at its narrowest. */
  shrink: number;
}

/** Each step is so much larger than the one before that a box gives up all its room before the next loses any. */
const STEP = 1e5;
/** As many as fit in the 32-bit float a browser keeps them in. */
const STEPS = 6;
/** The flex-shrink of the box that is the last but `at` to go. */
const shrinkOf = (at: number): number => STEP ** Math.min(at, STEPS);

/**
 * What a one-line card leaves off when it is full, the first to go first. The number and the marks stay. The title keeps its
 * narrowest until all of these are gone, and only then gets narrower.
 */
const COMPACT_GOES = ["screenshots", "sailWord", "project", "pr", "blocked", "title"] as const;

/** The flex-shrink of a part of a one-line card, for its `.card-run`. */
export const compactShrink = (part: (typeof COMPACT_GOES)[number]): number =>
  shrinkOf(COMPACT_GOES.length - 1 - COMPACT_GOES.indexOf(part));

/**
 * A line as boxes that give up their room one at a time when it is full, so the browser decides what fits without
 * anything being measured. A text starts at its narrowest and grows into the room there is, so it gets narrower first.
 * Then chips go, a run of them at a time and its last ones first (`.card-run` in index.css): the last run before a
 * filling space, back to the first, and what that space holds at the right edge after all of those. Then texts go in the
 * same order, one that is always on keeps only its mark, and last of all the pull requests keep only Merge and Fix.
 * A chip in `kept` never goes: it is in no run but its own.
 */
export function lineBoxes(layout: CardLayout, items: readonly CardItem[], kept: readonly CardPart[] = []): LineBox[] {
  const isKept = (item: CardItem) => !isSpace(item) && kept.includes(item);
  const boxes: Array<{ kind: LineBox["kind"]; items: CardItem[]; right: boolean }> = [];
  let right = false;
  for (const item of items) {
    const wide = isWide(layout, item);
    if (wide) right = true;
    const kind = wide ? "fill" : isSpace(item) ? "chip" : cardPart(item).kind;
    const last = boxes.at(-1);
    if (kind === "chip" && last?.kind === "chip" && !isKept(item) && !isKept(last.items[0]!)) last.items.push(item);
    else boxes.push({ kind, items: [item], right });
  }
  const texts = boxes.filter((b) => b.kind === "text");
  const lastToGo = [
    texts.filter((b) => b.items[0] === "prs"),
    texts.filter((b) => isLocked(b.items[0]!)),
    texts.filter((b) => b.items[0] !== "prs" && !isLocked(b.items[0]!)),
    boxes.filter((b) => b.kind === "chip" && !isKept(b.items[0]!)),
  ].flatMap((group) => [...group.filter((b) => b.right), ...group.filter((b) => !b.right)]);
  return boxes.map((box) => {
    const { kind, items: on } = box;
    // The current step's words end in an ellipsis, where labels would be cut through a chip: it gets its room after them.
    const grow = kind === "fill" ? 1 : kind !== "text" ? 0 : on[0] === "progress" ? STEP : STEP ** 2;
    const at = lastToGo.indexOf(box);
    return { kind, items: on, grow, shrink: at < 0 ? 0 : shrinkOf(at) };
  });
}

// ---- Reading a saved one

const isPart = (value: unknown): value is CardPart => typeof value === "string" && Object.hasOwn(CARD_PARTS, value);
const isSavedSpace = (value: unknown): value is CardSpace =>
  typeof value === "string" && /^space-[1-9]\d{0,5}$/.test(value);

/**
 * A layout from storage, which may be from another version or damaged. Unknown and repeated ids are dropped, and a part
 * it doesn't have (a later version's) goes beside its neighbour on the standard card.
 */
export function normalizeCardLayout(stored: unknown): CardLayout {
  if (typeof stored !== "object" || stored === null) return DEFAULT_CARD_LAYOUT;
  const saved = stored as Partial<Record<keyof CardLayout, unknown>>;
  if (!Array.isArray(saved.top) && !Array.isArray(saved.middle) && !Array.isArray(saved.bottom)) {
    return DEFAULT_CARD_LAYOUT;
  }
  const seen = new Set<CardItem>();
  const read = (value: unknown): CardItem[] =>
    (Array.isArray(value) ? value : []).filter((id: unknown): id is CardItem => {
      if (!(isPart(id) || isSavedSpace(id)) || seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
  let layout: CardLayout = {
    top: read(saved.top),
    middle: list(saved.middle)
      .map(read)
      .filter((items) => items.length > 0),
    bottom: read(saved.bottom),
    hidden: [...new Set(list(saved.hidden).filter(isPart))].filter((p) => !isLocked(p)),
    wide: [],
  };
  layout.wide = [...new Set(list(saved.wide).filter(isSavedSpace))].filter((s) => seen.has(s));
  for (const part of PART_IDS) if (!seen.has(part)) layout = addMissing(layout, part);
  return layout;
}

function addMissing(layout: CardLayout, part: CardPart): CardLayout {
  const home = placeOf(DEFAULT_CARD_LAYOUT, part)!;
  const target = (): CardTarget => {
    // First after a space there, it belongs to what follows it: at the right edge, not on the far side of the space.
    const next = home.items[home.index + 1];
    const afterSpace = home.index > 0 && isSpace(home.items[home.index - 1]!);
    const beside = afterSpace && next && !isSpace(next) ? placeOf(layout, next) : null;
    if (beside && next) return { area: beside.area, line: beside.line, before: next };
    const previous = home.items.slice(0, home.index).findLast((i) => !isSpace(i) && placeOf(layout, i));
    if (previous) {
      const { area, line, items, index } = placeOf(layout, previous)!;
      return { area, line, before: items[index + 1] ?? null };
    }
    if (home.area !== "middle") return { area: home.area, line: 0, before: layout[home.area][0] ?? null };
    // A line of its own, under the one its line follows on the standard card.
    const above = DEFAULT_CARD_LAYOUT.middle
      .slice(0, home.line)
      .flat()
      .map((i) => placeOf(layout, i))
      .findLast((place) => place?.area === "middle");
    return { area: "middle", newLine: above ? above.line + 1 : 0 };
  };
  const { hidden } = layout;
  return { ...placeItem(layout, part, target()), hidden };
}
