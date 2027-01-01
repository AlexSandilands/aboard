import { SECTION_IDS, SECTION_TITLES, type SectionColumn, type SectionId } from "./sections.logic";

/*
 * What the task's page is made of below Now, and how the user has laid it out: two cards (Description and Plan) and
 * three groups of folded rows (docs/features/board-layout.md, "The task's page").
 */

export const GROUP_IDS = ["work", "settings", "history"] as const;
export type GroupId = (typeof GROUP_IDS)[number];
/** What is a card of its own; every other section is a row of a group. */
type CardId = "description" | "plan";
export type BlockId = CardId | GroupId;
export type RowId = Exclude<SectionId, CardId>;
/** Anything the user can move or hide. */
export type PartId = BlockId | RowId;

export const PART_TITLES: Record<PartId, string> = {
  ...SECTION_TITLES,
  work: "Work",
  settings: "Settings",
  history: "History",
};

export interface SectionLayout {
  /** Every block, as one column shows them. The task window splits the same order over its two columns. */
  blocks: BlockId[];
  columns: Record<BlockId, SectionColumn>;
  rows: Record<GroupId, RowId[]>;
  hidden: PartId[];
  /** Explicit choices only; a missing id follows foldedByDefault. */
  collapsed: Partial<Record<SectionId, boolean>>;
}

// Where everything is by default, in the order it is shown: a block or section that isn't in these doesn't compile.
const BLOCK_COLUMNS: Record<BlockId, SectionColumn> = {
  description: "main",
  plan: "main",
  work: "rail",
  settings: "rail",
  history: "rail",
};
const ROW_GROUPS: Record<RowId, GroupId> = {
  review: "work",
  screenshots: "work",
  sessions: "work",
  links: "work",
  relations: "work",
  properties: "settings",
  sail: "settings",
  usage: "history",
  logbook: "history",
};
const rowsOf = (group: GroupId) => (Object.keys(ROW_GROUPS) as RowId[]).filter((row) => ROW_GROUPS[row] === group);

export const DEFAULT_LAYOUT: Readonly<SectionLayout> = {
  blocks: Object.keys(BLOCK_COLUMNS) as BlockId[],
  columns: BLOCK_COLUMNS,
  rows: { work: rowsOf("work"), settings: rowsOf("settings"), history: rowsOf("history") },
  hidden: [],
  collapsed: {},
};

export const isGroup = (id: unknown): id is GroupId => GROUP_IDS.includes(id as GroupId);
const isBlock = (id: unknown): id is BlockId => DEFAULT_LAYOUT.blocks.includes(id as BlockId);
const isSection = (id: unknown): id is SectionId => SECTION_IDS.includes(id as SectionId);
const isRow = (id: unknown): id is RowId => isSection(id) && !isBlock(id);

/** The cards are open and the rows are folded, on every task, so the page always has the same shape. */
export const foldedByDefault = (id: SectionId): boolean => isRow(id);
export const isFolded = (layout: Pick<SectionLayout, "collapsed">, id: SectionId): boolean =>
  layout.collapsed[id] ?? foldedByDefault(id);

const asRecord = (value: unknown) =>
  (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
const known = <T>(value: unknown, is: (id: unknown) => id is T): T[] =>
  Array.isArray(value) ? [...new Set(value.filter(is))] : [];

/** Puts the ids a saved list lacks after the one they follow by default, or first. */
function withMissing<T>(saved: ReadonlyArray<T>, missing: ReadonlyArray<T>, defaults: ReadonlyArray<T>): T[] {
  const list = [...saved];
  for (const id of missing) {
    const before = new Set(defaults.slice(0, defaults.indexOf(id)));
    list.splice(list.findLastIndex((other) => before.has(other)) + 1, 0, id);
  }
  return list;
}

/**
 * Re-validates a stored layout: unknown ids, values and duplicates are dropped, and every block and row it lacks (one
 * added since) is put where it is by default.
 */
export function normalizeSectionLayout(stored: unknown): SectionLayout {
  const saved = asRecord(stored);
  const defaults = DEFAULT_LAYOUT;
  const blocks = known(saved.blocks, isBlock);
  const savedRows = asRecord(saved.rows);
  const placed = new Set<RowId>();
  const rows = Object.fromEntries(
    GROUP_IDS.map((group) => {
      const own = known(savedRows[group], isRow).filter((id) => !placed.has(id));
      own.forEach((id) => placed.add(id));
      return [group, own];
    }),
  ) as Record<GroupId, RowId[]>;
  for (const group of GROUP_IDS) {
    const missing = defaults.rows[group].filter((id) => !placed.has(id));
    rows[group] = withMissing(rows[group], missing, defaults.rows[group]);
  }
  const columns = asRecord(saved.columns);
  const collapsed: SectionLayout["collapsed"] = {};
  for (const [id, value] of Object.entries(asRecord(saved.collapsed))) {
    if (isSection(id) && typeof value === "boolean") collapsed[id] = value;
  }
  return {
    blocks: withMissing(
      blocks,
      defaults.blocks.filter((id) => !blocks.includes(id)),
      defaults.blocks,
    ),
    columns: Object.fromEntries(
      defaults.blocks.map((id) => {
        const column = columns[id];
        return [id, column === "main" || column === "rail" ? column : defaults.columns[id]];
      }),
    ) as SectionLayout["columns"],
    rows,
    hidden: known(saved.hidden, (id): id is PartId => isBlock(id) || isRow(id)),
    collapsed,
  };
}

/** Moves `id` to where `over` sits, as a sortable list drop does. */
function moved<T>(list: ReadonlyArray<T>, id: T, over: T): T[] {
  const to = list.indexOf(over);
  if (to < 0 || !list.includes(id)) return [...list];
  const next = list.filter((other) => other !== id);
  next.splice(to, 0, id);
  return next;
}

export const groupOf = (rows: SectionLayout["rows"], row: RowId): GroupId =>
  GROUP_IDS.find((group) => rows[group].includes(row))!;

export const moveBlock = (layout: SectionLayout, id: BlockId, over: BlockId): Pick<SectionLayout, "blocks"> => ({
  blocks: moved(layout.blocks, id, over),
});

/** Puts a block in the task window's other column: at `over`'s place, or after the column's last block. */
export function moveBlockToColumn(
  layout: SectionLayout,
  id: BlockId,
  column: SectionColumn,
  over?: BlockId,
): Pick<SectionLayout, "blocks" | "columns"> {
  const blocks = layout.blocks.filter((block) => block !== id);
  const last = blocks.findLastIndex((block) => layout.columns[block] === column);
  const at = over && over !== id ? blocks.indexOf(over) : last < 0 ? layout.blocks.indexOf(id) : last + 1;
  blocks.splice(at, 0, id);
  return { blocks, columns: { ...layout.columns, [id]: column } };
}

/** Puts a row in a group: at `over`'s place, or last. */
export function moveRowToGroup(
  layout: SectionLayout,
  id: RowId,
  group: GroupId,
  over?: RowId,
): Pick<SectionLayout, "rows"> {
  const rows = Object.fromEntries(
    GROUP_IDS.map((other) => [other, layout.rows[other].filter((row) => row !== id)]),
  ) as Record<GroupId, RowId[]>;
  const at = over ? rows[group].indexOf(over) : -1;
  rows[group].splice(at < 0 ? rows[group].length : at, 0, id);
  return { rows };
}

export function moveRow(layout: SectionLayout, id: RowId, over: RowId): Pick<SectionLayout, "rows"> {
  const group = groupOf(layout.rows, over);
  if (groupOf(layout.rows, id) !== group) return moveRowToGroup(layout, id, group, over);
  return { rows: { ...layout.rows, [group]: moved(layout.rows[group], id, over) } };
}

/** A block to show, with the sections in it: itself, or a group's rows. */
export interface ShownBlock {
  id: BlockId;
  column: SectionColumn;
  sections: SectionId[];
}

/**
 * What the page shows of a task, in order: the blocks and rows that aren't hidden and apply to it (`exclude` has those
 * that don't). A group with nothing left in it goes too.
 */
export function shownBlocks(layout: SectionLayout, exclude: ReadonlyArray<SectionId>): ShownBlock[] {
  const shows = (id: PartId) => !layout.hidden.includes(id) && !exclude.includes(id as SectionId);
  return layout.blocks.filter(shows).flatMap((id) => {
    const sections: SectionId[] = isGroup(id) ? layout.rows[id].filter(shows) : [id];
    return sections.length ? [{ id, column: layout.columns[id], sections }] : [];
  });
}
