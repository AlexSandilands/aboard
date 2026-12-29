import { FILTER_KEYS, readFilterToken, type FilterKey, type TaskSummary } from "@repo/contracts";
import { HAS_CHOICES, IS_CHOICES, SAIL_CHOICES, taskHas, TIER_CHOICES } from "~/components/board/boardFilters.logic";
import { STATUS_ORDER } from "~/components/board/board.logic";
import {
  DATE_VALUES,
  isApart,
  isDateKey,
  lastWord,
  mistakeFix,
  nearest,
  readValue,
  noSecondValue,
  typedValues,
  valueName,
  valueText,
  withKey,
  wrongValue,
  type FilterNames,
  type FilterTerm,
  type WrongValue,
} from "./filterTerms.logic";

/** The kinds of filter the panel lists, each a page of choices. */
export const CATEGORIES = [
  { id: "show", label: "Show", keys: ["is", "has"] },
  { id: "status", label: "Status", keys: ["status"] },
  { id: "label", label: "Labels", keys: ["label"] },
  { id: "epic", label: "Epic", keys: ["epic"] },
  { id: "tier", label: "Model tier", keys: ["tier"] },
  { id: "sail", label: "Sail flag", keys: ["sail"] },
  { id: "updated", label: "Updated", keys: ["updated"] },
  { id: "created", label: "Created", keys: ["created"] },
  { id: "due", label: "Due", keys: ["due"] },
  { id: "project", label: "Project", keys: ["project"] },
] as const satisfies ReadonlyArray<{ id: string; label: string; keys: ReadonlyArray<FilterKey> }>;
export type CategoryId = (typeof CATEGORIES)[number]["id"];

/**
 * One thing to filter by, and how many tasks it is true of. A date has no number, as it changes by the minute, and nor has
 * a label that only epics have: it brings their tasks, which don't have it themselves.
 */
export interface Choice {
  key: FilterKey;
  value: string;
  count: number | null;
}

/** The tasks the choices are counted in: `scoped` to the chosen projects, but for the filters that look at every project. */
export interface CountedTasks {
  all: ReadonlyArray<TaskSummary>;
  scoped: ReadonlyArray<TaskSummary>;
}

function valuesOf(key: FilterKey, names: FilterNames): ReadonlyArray<string> {
  switch (key) {
    case "is":
      return IS_CHOICES.map((c) => c.value);
    case "has":
      return HAS_CHOICES.map((c) => c.value);
    case "status":
      return STATUS_ORDER;
    case "tier":
      return TIER_CHOICES.map((c) => c.value);
    case "sail":
      return SAIL_CHOICES.map((c) => c.value);
    case "label":
      return names.labels;
    case "epic":
      return names.epics.map((epic) => epic.id);
    case "project":
      return names.projects.map((project) => project.id);
    case "updated":
    case "created":
    case "due":
      return DATE_VALUES[key];
  }
}

/** What a key can be set to, with its counts. Labels come by use, the rest in the order the board has them. */
export function choicesOf(key: FilterKey, names: FilterNames, tasks: CountedTasks): Choice[] {
  const inTasks = (value: string) => {
    // These two look at every project, whichever are chosen.
    const counted = key === "project" || (key === "is" && value === "active") ? tasks.all : tasks.scoped;
    return counted.filter((task) => task.kind !== "epic" && taskHas(task, { key, value }, 0)).length;
  };
  const choices = valuesOf(key, names).map((value): Choice => ({
    key,
    value,
    count: isDateKey(key) || (key === "is" && value === "archived") ? null : inTasks(value),
  }));
  if (key !== "label") return choices;
  const onEpics = new Set(tasks.scoped.flatMap((task) => (task.kind === "epic" ? task.labels : [])));
  return choices
    .map((choice) => (choice.count === 0 && onEpics.has(choice.value) ? { ...choice, count: null } : choice))
    .sort((a, b) => (b.count ?? 0) - (a.count ?? 0) || (a.value < b.value ? -1 : 1));
}

/** The labels worth a row: those in the chosen projects, on epics too, and `kept`, such as the ones already filtered by. */
export const labelsInUse = (choices: ReadonlyArray<Choice>, kept: ReadonlySet<string>): Choice[] =>
  choices.filter(({ value, count }) => count !== 0 || kept.has(value));

/** Something to pick from the list under the field. */
export type Suggestion =
  /**
   * Puts the filter in the place of the word being typed. With a value typed before it that can't be applied, `typed` is
   * the whole filter as text: finished, it is a mistake that still has all of it.
   */
  | { kind: "term"; id: string; term: FilterTerm; choice: Choice; code: string; name: string; typed: string | null }
  /** Goes on typing after the key. */
  | { kind: "key"; id: string; text: string; hint: string }
  /** Leaves the words as they are, and closes the field. */
  | { kind: "search"; id: string; words: string };

/** What the field says about the word being typed, with a button that puts it right. */
export type TypingNote =
  /** A value that can't be applied. `use` is the filter with the nearest one that can. */
  | { kind: "wrong-value"; key: FilterKey; not: boolean; wrong: WrongValue; use: FilterTerm | null }
  /** Not a key: the word is searched for. `use` is the word with the nearest key. */
  | { kind: "no-key"; key: string; use: string | null };

export interface Suggestions {
  note: TypingNote | null;
  groups: ReadonlyArray<{ heading: string | null; options: ReadonlyArray<Suggestion> }>;
  /** How many more there are than the list shows. */
  more: number;
  /** An example of what else can be typed here, or null. */
  tip: "date" | "several" | null;
}

/** The most the list shows at once, and the most it adds to a plain word. */
const SHOWN = 9;
const SHOWN_WITH_WORDS = 7;

const NAMED_BY_WORD: ReadonlyArray<FilterKey> = ["status", "label", "is", "has", "epic", "project"];

const KEY_HINTS: Record<FilterKey, string> = {
  is: "attention, blocked, priority, active…",
  has: "pr, plan",
  status: "backlog, planned, in-progress, review, done",
  label: "a label",
  epic: "an epic's number",
  tier: "light, standard, deep, none",
  sail: "on, off, default",
  updated: "<7d, >30d",
  created: "<7d, >30d",
  due: "overdue, <7d",
  project: "a project's name",
};

const keyOption = (key: FilterKey, not: boolean): Suggestion => ({
  kind: "key",
  id: `key-${key}`,
  text: `${not ? "-" : ""}${key}:`,
  hint: KEY_HINTS[key],
});

const NONE: Suggestions = { note: null, groups: [], more: 0, tip: null };

/** What the list offers for the word being typed; empty while there is none, when the panel shows instead. */
export function suggest(text: string, names: FilterNames, tasks: CountedTasks): Suggestions {
  const word = lastWord(text);
  if (!word) return NONE;
  const typed = readFilterToken(word);
  if (typed) return suggestValues(word, typed, names, tasks);

  const not = word.startsWith("-");
  const start = word.replace(/^-/, "").toLowerCase();
  if (!start)
    return { ...NONE, groups: [{ heading: "Leave out", options: FILTER_KEYS.map((key) => keyOption(key, true)) }] };
  const unknown = /^-?([a-z]+):/i.exec(word)?.[1] ?? null;
  const meant = unknown === null ? null : nearest(unknown, FILTER_KEYS);
  const keys = FILTER_KEYS.filter((key) => key.startsWith(start));
  const values = start.startsWith('"')
    ? []
    : NAMED_BY_WORD.flatMap((key) => choicesOf(key, names, tasks)).filter(
        ({ key, value }) =>
          !(not && !canLeaveOut(key, value)) &&
          (valueText(key, value, names).startsWith(start) || wordStarts(valueName(key, value, names), start)),
      );
  const options = [
    ...keys.map((key) => keyOption(key, not)),
    ...values.slice(0, SHOWN_WITH_WORDS).map((choice) => termOption(choice, not, NOTHING_BEFORE, names)),
  ];
  const search: Suggestion = { kind: "search", id: "search", words: text.trim() };
  return {
    note: unknown === null ? null : { kind: "no-key", key: unknown, use: meant && withKey(word, meant) },
    groups: [
      { heading: null, options: [search] },
      ...(options.length > 0 ? [{ heading: "Or filter by", options }] : []),
    ],
    more: 0,
    tip: null,
  };
}

const canLeaveOut = (key: FilterKey, value: string) => key !== "is" || (value !== "active" && value !== "archived");

const wordStarts = (name: string, start: string): boolean =>
  name
    .toLowerCase()
    .split(/\s+/)
    .some((part) => part.startsWith(start));

/** The values before the last comma. */
interface Before {
  /** As typed. */
  typed: ReadonlyArray<string>;
  /** What those mean that can be applied. */
  known: ReadonlyArray<string>;
}
const NOTHING_BEFORE: Before = { typed: [], known: [] };

const quoted = (value: string): string => (/\s/.test(value) ? `"${value}"` : value);

function termOption(choice: Choice, not: boolean, before: Before, names: FilterNames): Suggestion {
  const { key, value } = choice;
  const text = valueText(key, value, names);
  const name = valueName(key, value, names);
  return {
    kind: "term",
    id: `term-${key}-${value}`,
    term: { key, values: [...before.known, value], not },
    choice,
    code: `${not ? "-" : ""}${key}:${text}`,
    name: name === text ? "" : name,
    typed:
      before.known.length === before.typed.length
        ? null
        : `${not ? "-" : ""}${key}:${[...before.typed, text].map(quoted).join(",")}`,
  };
}

/** `label:bug,u`: the values that go on from what is after the last comma, the best matches first. */
function suggestValues(
  token: string,
  { key, value, not }: { key: FilterKey; value: string; not: boolean },
  names: FilterNames,
  tasks: CountedTasks,
): Suggestions {
  const raw = value.replaceAll('"', "");
  const comma = raw.lastIndexOf(",");
  const part = raw
    .slice(comma + 1)
    .trim()
    .toLowerCase();
  const typed = comma < 0 ? [] : typedValues(raw.slice(0, comma));
  const had = typed.flatMap((one) => readValue(key, one, not, names) ?? []);
  const wrongNote = (wrong: WrongValue): TypingNote => ({
    kind: "wrong-value",
    key,
    not,
    wrong,
    use: mistakeFix({ token, key, not, wrong }, names),
  });
  const unknown = typed.find((one) => readValue(key, one, not, names) === null);
  const why = noSecondValue(key, not);
  if (unknown === undefined && had.length > 0 && why) return { ...NONE, note: wrongNote({ value: part, why }) };
  const rank = (choice: Choice) => {
    const text = valueText(key, choice.value, names).replace(/^#/, "");
    const wanted = part.replace(/^#/, "");
    if (text === wanted) return 0;
    if (text.startsWith(wanted)) return 1;
    if (wordStarts(valueName(key, choice.value, names), wanted)) return 2;
    return text.includes(wanted) || valueName(key, choice.value, names).toLowerCase().includes(wanted) ? 3 : null;
  };
  const found = choicesOf(key, names, tasks)
    .filter((choice) => !had.includes(choice.value) && !(not && !canLeaveOut(key, choice.value)))
    .flatMap((choice) => {
      const at = rank(choice);
      return at === null ? [] : [{ choice, at }];
    })
    .sort((a, b) => a.at - b.at)
    .map(({ choice }) => choice);
  if (isDateKey(key) && part && !found.some((choice) => choice.value === part)) {
    const own = readValue(key, part, not, names);
    if (own) found.unshift({ key, value: own, count: null });
  }
  const wrong = unknown ?? (found.length === 0 && part ? part : undefined);
  const heading = CATEGORIES.find((c) => (c.keys as ReadonlyArray<FilterKey>).includes(key))!.label;
  return {
    note: wrong === undefined ? null : wrongNote(wrongValue(key, wrong, not, names)),
    groups:
      found.length === 0
        ? []
        : [
            {
              heading: key === "has" ? "Has" : heading,
              options: found.slice(0, SHOWN).map((choice) => termOption(choice, not, { typed, known: had }, names)),
            },
          ],
    more: Math.max(found.length - SHOWN, 0),
    tip: isDateKey(key) ? "date" : isApart(key) || noSecondValue(key, not) ? null : "several",
  };
}
