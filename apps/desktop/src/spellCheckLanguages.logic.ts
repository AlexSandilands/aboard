/** What Chromium checks with when it knows nothing of the system's language. */
const FALLBACK = "en-US";
/** Regions that write English as the US does; the rest without a dictionary of their own (New Zealand) as Britain does. */
const AMERICAN_ENGLISH = new Set(["us", "ph", "pr", "gu", "vi", "as", "mp", "um", "lr"]);

const languageOf = (tag: string) => tag.split("-")[0]!;

/**
 * The dictionaries to check with, from the languages the system prefers; null leaves the ones in use alone. Those are
 * replaced only while they are the one Electron starts with, which it takes from the app's locale: any other list was
 * chosen, by the user or by an earlier start.
 */
export function spellCheckLanguages(input: {
  current: readonly string[];
  /** The app's locale (`app.getLocale()`). */
  locale: string;
  /** The system's languages, most wanted first (`app.getPreferredSystemLanguages()`). */
  preferred: readonly string[];
  available: readonly string[];
}): string[] | null {
  const { current, locale, available } = input;
  if (current.length > 1 || (current[0] && current[0] !== FALLBACK && current[0] !== locale)) return null;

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
  const next = [...languages];
  return next.length === 0 || (next.length === 1 && next[0] === current[0]) ? null : next;
}
