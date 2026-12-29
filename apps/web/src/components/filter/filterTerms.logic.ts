import {
  closeQuote,
  normalizeLabel,
  parseTaskNumberRef,
  readFilterToken,
  searchTokens,
  TASK_STATUSES,
  taskLabel,
  type FilterKey,
  type NumberedTask,
} from "@repo/contracts";
import {
  EMPTY_FILTERS,
  HAS_CHOICES,
  IS_CHOICES,
  readDate,
  SAIL_CHOICES,
  sortExclusions,
  TIER_CHOICES,
  type FilterState,
  type SailChoice,
  type TierChoice,
} from "~/components/board/boardFilters.logic";
import { STATUS_ORDER } from "~/components/board/board.logic";

/**
 * One typed filter, a chip in the field: `label:bug,ui` or `-status:done`. Its values are written as the URL's params
 * have them (`in_progress`, an epic's id); `valueText` and `readValue` turn them into what is typed and back.
 */
export interface FilterTerm {
  key: FilterKey;
  /** Any of these; for `not`, none of them. */
  values: ReadonlyArray<string>;
  not: boolean;
}

/** What the filters' values are called on this board. */
export interface FilterNames {
  /** The labels in use. */
  labels: ReadonlyArray<string>;
  epics: ReadonlyArray<NumberedTask & { id: string; title: string }>;
  projects: ReadonlyArray<{ id: string; title: string }>;
}

/** The board's filters and the projects it is scoped to, which together are what the field shows. */
export interface FilterSet {
  filters: FilterState;
  projectIds: ReadonlyArray<string>;
}

/** What is typed besides the filters: the words to search for, and the filters that can't be applied. */
export type TypedText = Pick<FilterState, "text" | "mistakes">;

/** A task has one of these at most, so a new one takes the place of the old. */
const ONE_VALUE: ReadonlySet<FilterKey> = new Set(["epic", "updated", "created", "due"]);
/** Each of these is a filter of its own: a task must pass all of them. */
export const isApart = (key: FilterKey): boolean => key === "is" || key === "has";
export const isDateKey = (key: FilterKey): key is "updated" | "created" | "due" =>
  key === "updated" || key === "created" || key === "due";

/** What `is:` and `has:` turn on. */
const FLAGS = {
  "is:attention": "attention",
  "is:approval": "approval",
  "is:blocked": "blocked",
  "is:priority": "priority",
  "is:manual": "manual",
  "is:active": "inProgress",
  "is:archived": "archived",
  "has:pr": "hasPr",
  "has:plan": "hasPlan",
} as const satisfies Record<string, keyof FilterState>;

/** The filters as terms, in one order whatever order they were set in. */
export function filterTerms({ filters, projectIds }: FilterSet): FilterTerm[] {
  const terms: FilterTerm[] = [];
  const put = (key: FilterKey, values: ReadonlyArray<string>, not = false) => {
    if (values.length === 0) return;
    if (isApart(key)) for (const value of values) terms.push({ key, values: [value], not });
    else terms.push({ key, values, not });
  };
  put("project", projectIds);
  put("status", filters.statuses);
  put("label", filters.labels);
  put("epic", filters.epicId === null ? [] : [filters.epicId]);
  put("tier", filters.tiers);
  put("sail", filters.sail);
  for (const [name, field] of Object.entries(FLAGS)) {
    const [key, value] = name.split(":") as [FilterKey, string];
    if (filters[field]) put(key, [value]);
  }
  for (const key of ["updated", "created", "due"] as const) put(key, filters[key] === null ? [] : [filters[key]]);
  const excluded = new Map<FilterKey, string[]>();
  for (const { key, value } of filters.excluded) excluded.set(key, [...(excluded.get(key) ?? []), value]);
  for (const [key, values] of excluded) put(key, values, true);
  return terms;
}

/** The terms as filters again, with what is typed beside them left as it is. */
export function filtersOf(terms: ReadonlyArray<FilterTerm>, { text, mistakes }: TypedText): FilterSet {
  const wanted = (key: FilterKey) => terms.flatMap((term) => (term.key === key && !term.not ? term.values : []));
  const flags = Object.fromEntries(
    Object.entries(FLAGS).map(([name, field]) => {
      const [key, value] = name.split(":") as [FilterKey, string];
      return [field, wanted(key).includes(value)];
    }),
  ) as Record<(typeof FLAGS)[keyof typeof FLAGS], boolean>;
  const ordered = <T extends string>(key: FilterKey, choices: ReadonlyArray<T>) =>
    choices.filter((choice) => wanted(key).includes(choice));
  return {
    projectIds: wanted("project"),
    filters: {
      ...EMPTY_FILTERS,
      ...flags,
      text,
      mistakes,
      statuses: ordered("status", STATUS_ORDER),
      tiers: ordered<TierChoice>(
        "tier",
        TIER_CHOICES.map((c) => c.value),
      ),
      sail: ordered<SailChoice>(
        "sail",
        SAIL_CHOICES.map((c) => c.value),
      ),
      labels: wanted("label"),
      epicId: wanted("epic").at(-1) ?? null,
      updated: wanted("updated").at(-1) ?? null,
      created: wanted("created").at(-1) ?? null,
      due: wanted("due").at(-1) ?? null,
      excluded: sortExclusions(
        terms.flatMap(({ key, values, not }) => (not ? values.map((value) => ({ key, value })) : [])),
      ),
    },
  };
}

/** Whether both are the same filter with maybe other values. */
const sameKind = (a: FilterTerm, b: FilterTerm) => a.key === b.key && a.not === b.not;

/** The terms without these values of a key, wanted or left out. */
const without = (terms: ReadonlyArray<FilterTerm>, key: FilterKey, values: ReadonlyArray<string>): FilterTerm[] =>
  terms
    .map((term) => (term.key === key ? { ...term, values: term.values.filter((v) => !values.includes(v)) } : term))
    .filter((term) => term.values.length > 0);

/** The terms with one more. It joins the one there is about the same thing, and wins from its opposite. */
export function addTerm(terms: ReadonlyArray<FilterTerm>, term: FilterTerm): FilterTerm[] {
  const { key, not } = term;
  // The in-progress filter looks across every project, so choosing some ends it.
  if (key === "project" && !not) terms = without(terms, "is", ["active"]);
  if (isApart(key))
    return [...without(terms, key, term.values), ...term.values.map((value) => ({ key, values: [value], not }))];
  const one = takesOneValue(key, not);
  const rest = without(terms, key, term.values).filter((t) => !(one && sameKind(t, term)));
  const values = one ? term.values.slice(-1) : term.values;
  if (!rest.some((t) => sameKind(t, term))) return [...rest, { key, values, not }];
  return rest.map((t) => (sameKind(t, term) ? { ...t, values: [...t.values, ...values] } : t));
}

/** Whether a value is asked for, left out, or neither. */
export function valueState(
  terms: ReadonlyArray<FilterTerm>,
  key: FilterKey,
  value: string,
): "wanted" | "excluded" | null {
  const term = terms.find((t) => t.key === key && t.values.includes(value));
  return term ? (term.not ? "excluded" : "wanted") : null;
}

/** Turns one value on, or off when it is on already. */
export function toggleValue(
  terms: ReadonlyArray<FilterTerm>,
  key: FilterKey,
  value: string,
  not = false,
): FilterTerm[] {
  const on = valueState(terms, key, value) === (not ? "excluded" : "wanted");
  return on ? without(terms, key, [value]) : addTerm(terms, { key, values: [value], not });
}

/** What makes a term the same one after a change: chips are keyed and ordered by it. */
export const termId = ({ key, values, not }: FilterTerm): string =>
  `${not ? "-" : ""}${key}${isApart(key) ? `:${values[0]}` : ""}`;

/** The terms in the order they came into the field (`seen`), the rest after them. */
export function inOrderSeen(terms: ReadonlyArray<FilterTerm>, seen: ReadonlyArray<string>): FilterTerm[] {
  const rank = (term: FilterTerm) => {
    const at = seen.indexOf(termId(term));
    return at < 0 ? seen.length : at;
  };
  return [...terms].sort((a, b) => rank(a) - rank(b));
}

/** `Web shop` as `web-shop`: how a project is typed. */
const slug = (title: string): string =>
  title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "") || "project";

/** What each project is typed as. Of two with one name, the later has a number after it. */
export function projectSlugs(projects: FilterNames["projects"]): ReadonlyMap<string, string> {
  const slugs = new Map<string, string>();
  const taken = new Set<string>();
  for (const project of projects) {
    const base = slug(project.title);
    let name = base;
    for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
    taken.add(name);
    slugs.set(project.id, name);
  }
  return slugs;
}

/** A value as it is typed and shown on its chip. */
export function valueText(key: FilterKey, value: string, names: FilterNames): string {
  if (key === "status") return value.replaceAll("_", "-");
  if (key === "epic") {
    const epic = names.epics.find((e) => e.id === value);
    return epic ? taskLabel(epic) : "unknown";
  }
  if (key === "project") return projectSlugs(names.projects).get(value) ?? "unknown";
  return value;
}

/** A term as it is typed: `-label:docs,ui`. Several of `is:` or `has:` are written apart, as the chips they become. */
export function termText({ key, values, not }: FilterTerm, names: FilterNames): string {
  const start = `${not ? "-" : ""}${key}:`;
  const written = values.map((value) => valueText(key, value, names));
  return isApart(key) ? written.map((value) => start + value).join(" ") : start + written.join(",");
}

const CHOICES: Partial<Record<FilterKey, ReadonlyArray<string>>> = {
  status: STATUS_ORDER,
  tier: TIER_CHOICES.map((c) => c.value),
  sail: SAIL_CHOICES.map((c) => c.value),
  is: IS_CHOICES.map((c) => c.value),
  has: HAS_CHOICES.map((c) => c.value),
};

/** What a typed value means, as the URL has it, or null when the board has no such thing. */
export function readValue(key: FilterKey, typed: string, not: boolean, names: FilterNames): string | null {
  const text = typed.trim().toLowerCase();
  if (isDateKey(key)) return readDate(key, text);
  if (key === "label") {
    const label = normalizeLabel(text);
    return names.labels.includes(label) ? label : null;
  }
  if (key === "epic") {
    const byNumber = parseTaskNumberRef(text).flatMap(({ prefix, number }) =>
      names.epics.filter((e) => e.number === number && (e.numberPrefix ?? "") === prefix),
    );
    return (byNumber[0] ?? names.epics.find((e) => e.title.toLowerCase() === text))?.id ?? null;
  }
  if (key === "project") {
    const slugs = projectSlugs(names.projects);
    return names.projects.find((p) => slugs.get(p.id) === text || p.title.toLowerCase() === text)?.id ?? null;
  }
  if (key === "is" && not && (text === "active" || text === "archived")) return null;
  const choice = text.replace(/[\s-]+/g, key === "status" ? "_" : "-");
  return CHOICES[key]?.includes(choice) ? choice : null;
}

/** The values of a typed filter, cut at its commas and without quotes. */
export const typedValues = (value: string): string[] =>
  value
    .replaceAll('"', "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);

/** The value a filter can't be applied for, and why. */
export interface WrongValue {
  value: string;
  why:
    | "unknown"
    /** There is such a thing, but it can't be left out. */
    | "no-minus"
    /** A task has one of these at most, and this is one more. */
    | "one-value"
    /** After a comma, which means "or", but a task must pass each `is:` and `has:`. */
    | "apart";
}

/** A filter that can't be applied, such as one for a label the board doesn't have: it stays as typed and filters nothing. */
export interface Mistake {
  token: string;
  key: FilterKey;
  not: boolean;
  /** Null when nothing is wrong with it by now: the label was made since. */
  wrong: WrongValue | null;
}

/** Whether only one value of this filter can be asked for. Any number can be left out. */
export const takesOneValue = (key: FilterKey, not: boolean): boolean => ONE_VALUE.has(key) && !not;

/** Why a filter can't have a second value after a comma, or null when it can. */
export const noSecondValue = (key: FilterKey, not: boolean): "one-value" | "apart" | null =>
  not ? null : ONE_VALUE.has(key) ? "one-value" : isApart(key) ? "apart" : null;

/** A value that `readValue` knows nothing for. */
export const wrongValue = (key: FilterKey, value: string, not: boolean, names: FilterNames): WrongValue => ({
  value,
  why: not && readValue(key, value, false, names) !== null ? "no-minus" : "unknown",
});

/** A finished word of the field: a filter, one with a mistake in it, or null for a word to search for. */
export function readToken(token: string, names: FilterNames): { term: FilterTerm } | { mistake: Mistake } | null {
  const typed = readFilterToken(token);
  if (!typed) return null;
  const { key, not } = typed;
  token = closeQuote(token);
  const parts = typedValues(typed.value);
  const values = parts.map((part) => readValue(key, part, not, names));
  const wrong = parts.find((_, i) => values[i] === null);
  if (wrong !== undefined) return { mistake: { token, key, not, wrong: wrongValue(key, wrong, not, names) } };
  if (values.length === 0) return { mistake: { token, key, not, wrong: { value: "", why: "unknown" } } };
  const known = [...new Set(values as string[])];
  const why = noSecondValue(key, not);
  if (known.length > 1 && why) return { mistake: { token, key, not, wrong: { value: parts.at(-1)!, why } } };
  return { term: { key, not, values: known } };
}

/** The filters that couldn't be applied (`?mistakes=`), with what is wrong with each by now. */
export const readMistakes = (text: string, names: FilterNames): Mistake[] =>
  searchTokens(text).flatMap((token): Mistake[] => {
    const typed = readFilterToken(token);
    if (!typed) return [];
    const read = readToken(token, names);
    return [
      read && "mistake" in read
        ? read.mistake
        : { token: closeQuote(token), key: typed.key, not: typed.not, wrong: null },
    ];
  });

/** The mistakes as one text again. */
export const mistakesText = (mistakes: ReadonlyArray<Pick<Mistake, "token">>): string =>
  mistakes.map((mistake) => mistake.token).join(" ");

/** The word as it was typed with another key: `-lable:docs,ui` as `-label:docs,ui`. */
export const withKey = (word: string, key: string): string => word.replace(/^(-?)[a-z]+:/i, `$1${key}:`);

/** The word being typed: the last one, unless a space follows it. A quote that isn't closed yet keeps it open. */
export function lastWord(text: string): string {
  const token = searchTokens(text).at(-1) ?? "";
  return text.endsWith(token) ? token : "";
}

/**
 * Takes the finished filters out of what is typed, leaving the words and the word being typed. `all` finishes that one
 * too, as closing the field does; a key with nothing after it is dropped then.
 */
export function takeTerms(
  text: string,
  names: FilterNames,
  all = false,
): { text: string; terms: FilterTerm[]; mistakes: Mistake[] } {
  const tokens = searchTokens(text);
  const typing = all ? "" : lastWord(text);
  if (typing) tokens.pop();
  const terms: FilterTerm[] = [];
  const mistakes: Mistake[] = [];
  const words: string[] = [];
  for (const token of tokens) {
    const read = readToken(token, names);
    if (!read) words.push(token);
    else if ("term" in read) terms.push(read.term);
    else if (read.mistake.wrong?.value !== "") mistakes.push(read.mistake);
    else if (!all) words.push(token);
  }
  if (all) return { text: words.filter((word) => word !== "-").join(" "), terms, mistakes };
  if (terms.length + mistakes.length === 0) return { text, terms, mistakes };
  return { text: [...words, typing].join(" "), terms, mistakes };
}

/**
 * What of the typed text is searched for already: not a filter that isn't finished, nor a minus that starts one. A phrase
 * still being typed is closed.
 */
export const wordsWhileTyping = (text: string): string =>
  closeQuote(
    searchTokens(text)
      .filter((token) => token !== "-" && !readFilterToken(token))
      .join(" "),
  );

/** How many filters are on: the chips in the field but the project scope, with the words as one. */
export const filterCount = (filters: FilterState): number =>
  filterTerms({ filters, projectIds: [] }).length + searchTokens(filters.mistakes).length + (filters.text ? 1 : 0);

/** A way out of filters that nothing passes: a filter to take off, or with null the words, and the tasks that brings. */
export interface WayOut {
  term: FilterTerm | null;
  count: number;
}

/**
 * What helps when nothing passes the filters. `one`: each of several filters that alone hides tasks. `reset`: how many a
 * reset brings back when there is a single filter, so that taking it off is the same.
 */
export function waysOut(
  terms: ReadonlyArray<FilterTerm>,
  text: string,
  count: (terms: ReadonlyArray<FilterTerm>, text: string) => number,
): { one: WayOut[]; reset: number } {
  const all: Array<FilterTerm | null> = text ? [...terms, null] : [...terms];
  const ways = all.map((term) => ({
    term,
    count: term
      ? count(
          terms.filter((other) => termId(other) !== termId(term)),
          text,
        )
      : count(terms, ""),
  }));
  return ways.length === 1
    ? { one: [], reset: ways[0]!.count }
    : { one: ways.filter((way) => way.count > 0), reset: 0 };
}

/** How many edits it takes to make one word of the other. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++)
      next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + Number(a[i - 1] !== b[j - 1])));
    row = next;
  }
  return row[b.length]!;
}

const FEW_EDITS = 2;

/** What a mistyped word was most likely meant to be: the nearest of the words, at most two letters off. */
export function nearest(word: string, words: ReadonlyArray<string>): string | null {
  const text = word.toLowerCase();
  let best: { word: string; edits: number } | null = null;
  for (const candidate of words) {
    // A short word is two letters off from nearly every other one.
    const allowed = Math.min(FEW_EDITS, Math.max(1, Math.floor(text.length / 2)));
    if (Math.abs(candidate.length - text.length) > allowed) continue;
    const edits = distance(text, candidate.toLowerCase());
    if (edits <= allowed && (!best || edits < best.edits)) best = { word: candidate, edits };
  }
  return best?.word ?? null;
}

/** The words for a value: `In Progress`, an epic's title. */
export function valueName(key: FilterKey, value: string, names: FilterNames): string {
  const listed = {
    status: TASK_STATUSES,
    tier: TIER_CHOICES,
    sail: SAIL_CHOICES,
    is: IS_CHOICES,
    has: HAS_CHOICES,
  } as Partial<Record<FilterKey, ReadonlyArray<{ value: string; label: string }>>>;
  if (key === "epic") return names.epics.find((e) => e.id === value)?.title ?? "Unknown epic";
  if (key === "project") return names.projects.find((p) => p.id === value)?.title ?? "Unknown project";
  return listed[key]?.find((choice) => choice.value === value)?.label ?? dateName(key, value) ?? value;
}

const UNITS = { h: "hour", d: "day", w: "week" } as const;

/** `<7d` as "In the last 7 days"; null for a filter that isn't about a date. */
function dateName(key: FilterKey, value: string): string | null {
  if (!isDateKey(key)) return null;
  if (value === "overdue") return "Overdue";
  const count = Number(value.slice(1, -1));
  const time = `${count} ${UNITS[value.at(-1) as keyof typeof UNITS]}${count === 1 ? "" : "s"}`;
  const more = value.startsWith(">");
  if (key === "due") return more ? `In more than ${time}` : `Within ${time}`;
  return more ? `More than ${time} ago` : `In the last ${time}`;
}

/** The times a date filter offers. Any other can be typed. */
export const DATE_VALUES = {
  updated: ["<24h", "<7d", "<30d", ">30d"],
  created: ["<24h", "<7d", "<30d", ">30d"],
  due: ["overdue", "<7d", "<30d"],
} as const satisfies Partial<Record<FilterKey, ReadonlyArray<string>>>;

/** Everything a key can be set to on this board, as it is typed; of the times, those it offers. */
export function knownValues(key: FilterKey, names: FilterNames): string[] {
  if (key === "label") return [...names.labels];
  if (key === "epic") return names.epics.map(taskLabel);
  if (key === "project") return [...projectSlugs(names.projects).values()];
  if (isDateKey(key)) return [...DATE_VALUES[key]];
  return (CHOICES[key] ?? []).map((value) => valueText(key, value, names));
}

/** What a mistake was most likely meant to be, or null when nothing on the board is near it. */
export function mistakeFix({ token, key, not }: Mistake, names: FilterNames): FilterTerm | null {
  const parts = typedValues(readFilterToken(token)?.value ?? "");
  const known = knownValues(key, names);
  const values = parts.map((part) => {
    const own = readValue(key, part, not, names);
    if (own !== null) return own;
    const near = nearest(part, known);
    return near === null ? null : readValue(key, near, not, names);
  });
  if (values.length === 0 || values.includes(null)) return null;
  const all = [...new Set(values as string[])];
  return { key, not, values: takesOneValue(key, not) ? all.slice(-1) : all };
}
