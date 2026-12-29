/** What Chromium checks with when it knows nothing of the system's language. */
const FALLBACK = "en-US";
/** Regions that write English as the US does; the rest without a dictionary of their own (New Zealand) as Britain does. */
const AMERICAN_ENGLISH = new Set(["us", "ph", "pr", "gu", "vi", "as", "mp", "um", "lr"]);

const languageOf = (tag: string) => tag.split("-")[0]!;

export const sameLanguages = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((language, i) => language === b[i]);

/**
 * The dictionaries to check with, from the languages the system prefers; null leaves the ones in use alone. Electron
 * keeps the list in the profile, so it is the app's to change only while it is what the app left there (`last`) or the
 * one Electron starts with, which it takes from the app's locale. Any other was set by someone else.
 */
export function spellCheckLanguages(input: {
  current: readonly string[];
  /** The list as the app last left it; null before it has picked one. */
  last: readonly string[] | null;
  /** The app's locale (`app.getLocale()`). */
  locale: string;
  /** The system's languages, most wanted first (`app.getPreferredSystemLanguages()`). */
  preferred: readonly string[];
  available: readonly string[];
}): string[] | null {
  const { current, last, locale, available } = input;
  const seeded = current.length === 0 || (current.length === 1 && [FALLBACK, locale].includes(current[0]!));
  if (!seeded && !(last && sameLanguages(current, last))) return null;

  const find = (wanted: string) => available.find((language) => language.toLowerCase() === wanted);
  const tags = input.preferred.map((tag) => tag.split(/[.@]/)[0]!.replaceAll("_", "-").toLowerCase());
  // Linux follows en-NZ with a plain "en", which is the American dictionary: a language alone counts only when no
  // region of it is named.
  const withRegion = new Set(tags.filter((tag) => tag.includes("-")).map(languageOf));

  const languages = new Set<string>();
  for (const tag of tags) {
    const language = languageOf(tag);
    if (tag === language && withRegion.has(language)) continue;
    let match = tag === "en" ? find("en-us") : find(tag);
    if (!match && language === "en") match = find(AMERICAN_ENGLISH.has(tag.split("-").at(-1)!) ? "en-us" : "en-gb");
    match ??= find(language) ?? available.find((known) => known.toLowerCase().startsWith(`${language}-`));
    if (match) languages.add(match);
  }
  // With a dictionary for none of them, whatever is in use stays.
  return languages.size > 0 ? [...languages] : [...current];
}
