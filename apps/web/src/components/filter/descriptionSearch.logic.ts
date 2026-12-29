/** How long the typing pauses before the server is asked. */
export const LOOK_AFTER_MS = 250;

/** A letter alone is in nearly every description. */
const SHORTEST = 2;

/**
 * What to ask the server for these words: the same text however they were typed, or "" when they are too short to say
 * anything about a description.
 */
export const searchedInDescriptions = (words: ReadonlyArray<string>): string =>
  words.some((word) => word.length >= SHORTEST)
    ? words
        .toSorted()
        .map((word) => (/\s/.test(word) ? `"${word}"` : word))
        .join(" ")
    : "";
