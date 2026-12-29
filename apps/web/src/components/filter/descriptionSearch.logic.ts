/** How long the typing pauses before the server is asked. */
export const LOOK_AFTER_MS = 250;

/** What the board's search finds by description so far, by task id with the text around it. */
export interface DescriptionSearch {
  found: ReadonlyMap<string, string> | undefined;
  /** The server is still to answer, so there may be more. */
  looking: boolean;
}

/**
 * Where the search for `words` is: `asked` is what the server was asked for last, and `data` its answer. An answer for
 * other words says nothing about these, and until theirs comes nothing can be said not to be there.
 */
export function descriptionSearch(
  words: string,
  asked: string,
  data: ReadonlyMap<string, string> | undefined,
  pending: boolean,
): DescriptionSearch {
  if (words === "") return { found: undefined, looking: false };
  if (words !== asked) return { found: undefined, looking: true };
  return { found: data, looking: pending && data === undefined };
}

/** A letter alone is in nearly every description. */
const SHORTEST = 2;

/**
 * What to ask the server for these words: the same text however they were typed, or "" when they are too short to say
 * anything about a description. Each is in quotes, so that one like `status:done` isn't read as a filter.
 */
export const searchedInDescriptions = (words: ReadonlyArray<string>): string =>
  words.some((word) => word.length >= SHORTEST)
    ? words
        .toSorted()
        .map((word) => `"${word}"`)
        .join(" ")
    : "";

/** How much of an excerpt stays before the word where there is room for one short line. */
const SHORT_LEAD = 12;

/** The excerpt from just before the first of these words, for a line that has no room for all of it. */
export function fromMatch(excerpt: string, words: ReadonlyArray<string>): string {
  const text = excerpt.toLowerCase();
  const at = Math.min(...words.map((word) => text.indexOf(word)).filter((index) => index >= 0));
  if (!Number.isFinite(at) || at <= SHORT_LEAD) return excerpt;
  const space = excerpt.indexOf(" ", at - SHORT_LEAD);
  return `…${excerpt.slice(space < 0 || space >= at ? at : space + 1)}`;
}
