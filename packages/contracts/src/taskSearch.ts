import { z } from "zod";
import type { TaskSummary } from "./schemas.ts";
import { parseTaskNumberRef, taskNumberText } from "./taskNumbers.ts";

// The words and typed filters of the board's filter field (docs/features/saved-views.md#typed-filters): `rate limit
// label:bug -status:done`. What the page and the server both read of it; what a filter's value means is the page's.

/** What a typed filter can be about, in the order the field lists them. */
export const FILTER_KEYS = [
  "is",
  "has",
  "status",
  "label",
  "epic",
  "tier",
  "sail",
  "updated",
  "created",
  "due",
  "project",
] as const;
export type FilterKey = (typeof FILTER_KEYS)[number];

const isFilterKey = (key: string): key is FilterKey => (FILTER_KEYS as ReadonlyArray<string>).includes(key);

/** A word, a `"quoted phrase"`, or a `key:value` whose value may hold quotes too. */
const TOKEN = /-?[a-z]+:(?:"[^"]*"?|[^\s"])*|"[^"]*"?|\S+/gi;

/** The text cut into words, phrases and typed filters, each as it was written. */
export const searchTokens = (text: string): string[] => text.match(TOKEN) ?? [];

/** The text with its last quote closed, so that what is put after it isn't read as part of the phrase. */
export function closeQuote(text: string): string {
  const last = searchTokens(text).at(-1) ?? "";
  // Within a plain word (`5"`) a quote opens nothing.
  const open = /^(?:"|-?[a-z]+:)/i.test(last) && last.split('"').length % 2 === 0;
  return open ? `${text}"` : text;
}

export interface FilterToken {
  key: FilterKey;
  /** What is after the colon, as typed. */
  value: string;
  /** Written with a minus in front: leaves out what it names. */
  not: boolean;
}

/** `-label:docs` as its parts, or null when it isn't a typed filter: a plain word, or a key there is no filter for. */
export function readFilterToken(token: string): FilterToken | null {
  const [, minus, word, value] = /^(-?)([a-z]+):(.*)$/is.exec(token) ?? [];
  const key = word?.toLowerCase();
  return key !== undefined && isFilterKey(key) ? { key, value: value!, not: minus === "-" } : null;
}

/**
 * The text with what is written like a filter in quotes, so it reads as words in the field too. A search from before there
 * were typed filters may have `label:bug` in it, which it looks for as it stands.
 */
export const asWords = (text: string): string =>
  text.replace(TOKEN, (token) => (readFilterToken(token) ? `"${token.replaceAll('"', "")}"` : token));

/** What the text looks for, in lower case: every word and phrase, all of which a task must have. */
export const searchWords = (text: string): string[] =>
  searchTokens(text)
    .map((token) => token.replaceAll('"', "").trim().toLowerCase())
    .filter(Boolean);

/**
 * Whether a task's card says the word (in lower case): in its title, its number (`#42`, `42`, or `#e7` for a machine's
 * `#E7`), ticket keys or labels.
 */
export function cardSays(
  task: Pick<TaskSummary, "title" | "number" | "numberPrefix" | "labels" | "links">,
  word: string,
): boolean {
  if (task.title.toLowerCase().includes(word)) return true;
  const number = word.replace(/^#/, "");
  if (
    parseTaskNumberRef(number).length > 0 &&
    [String(task.number), taskNumberText(task).toLowerCase()].some((own) => own.startsWith(number))
  )
    return true;
  if (task.labels.some((label) => label.includes(word))) return true;
  return task.links.some((link) => link.kind === "ticket" && link.ref.key.toLowerCase().includes(word));
}

/** A task found by its description, which the board's page doesn't have. */
export const DescriptionHit = z.object({
  id: z.string(),
  /** The description around what was found, on one line. */
  excerpt: z.string(),
});
export type DescriptionHit = z.infer<typeof DescriptionHit>;

const EXCERPT_LENGTH = 120;
/** How much of it comes before the word. */
const EXCERPT_LEAD = 32;

/** A description as it reads: no pasted images, and on one line. */
export const readableDescription = (description: string): string =>
  description
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/^\s*(?:#{1,6}|[-*>]|\d+\.)\s+/gm, "")
    .replace(/\*\*|`/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** The part of a readable description around `word` (in lower case), cut at spaces. */
export function excerptAround(text: string, word: string): string {
  const at = Math.max(text.toLowerCase().indexOf(word), 0);
  const space = text.indexOf(" ", at - EXCERPT_LEAD);
  // One long word before it has no space to cut at.
  const start = at <= EXCERPT_LEAD ? 0 : space < 0 || space >= at ? at : space + 1;
  const rest = text.slice(start, start + EXCERPT_LENGTH);
  const cut = start + EXCERPT_LENGTH < text.length;
  return `${start > 0 ? "…" : ""}${cut ? `${rest.trimEnd()}…` : rest}`;
}
