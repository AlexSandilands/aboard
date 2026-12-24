import { NOT_PROJECT_KEYS, TICKET_SYSTEM_PRESETS, type TicketSystem } from "@repo/contracts";

// A tracker's two regular expressions, from what a person knows: its project keys and an issue's address
// (docs/features/ticket-systems.md#project-keys). A pattern written by hand is never replaced.

type Patterns = Pick<TicketSystem, "keyPattern" | "urlPattern">;
type Tracker = Pick<TicketSystem, "keyPattern" | "urlPattern" | "linkTemplate">;

const KEY = "[A-Z][A-Z0-9_]*";
const NUMBER = String.raw`-\d+`;
const ANY_KEY = `[A-Z][A-Z0-9_]+${NUMBER}`;
const NOT_STANDARDS = `(?!(?:${NOT_PROJECT_KEYS})-)`;
/** The patterns that take any project's key: this page's, the presets' and those from before they left standards out. */
const ANY_KEYS: ReadonlySet<string> = new Set(
  [ANY_KEY, `[A-Z][A-Z0-9]+${NUMBER}`].flatMap((any) => [any, NOT_STANDARDS + any]),
);
const ONE_KEY = new RegExp(String.raw`^(${KEY})-\\d\+$`);
const SOME_KEYS = new RegExp(String.raw`^\(\?:(${KEY}(?:\|${KEY})*)\)-\\d\+$`);

/** The project keys a pattern stands for: [] for any, null for one written by hand that isn't just keys. */
export function keysOf(pattern: string | undefined): string[] | null {
  if (!pattern || ANY_KEYS.has(pattern)) return [];
  return (SOME_KEYS.exec(pattern) ?? ONE_KEY.exec(pattern))?.[1]?.split("|") ?? null;
}

/** The keys someone typed, however they separated them. */
export const readKeys = (text: string): string[] => [
  ...new Set(
    text
      .toUpperCase()
      .split(/[^A-Z0-9_]+/)
      .filter((key) => /^[A-Z]/.test(key)),
  ),
];

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const keyIn = (keys: readonly string[]) => (keys.length > 0 ? `(?:${keys.join("|")})${NUMBER}` : ANY_KEY);

function urlPatternFor(keys: readonly string[], linkTemplate: string | undefined): string | undefined {
  // Until it is changed, a preset's address names nobody's site, while the preset's pattern takes any.
  const preset = TICKET_SYSTEM_PRESETS.find((p) => p.system.linkTemplate === linkTemplate)?.system;
  if (preset?.urlPattern && keys.length === 0) return preset.urlPattern;
  const key = keyIn(keys);
  if (preset?.urlPattern) return preset.urlPattern.replace(/\(\[A-Z\]\[[^\]]+\]\+-\\d\+\)/, () => `(${key})`);
  const [before, after] = (linkTemplate ?? "").split("{key}");
  if (!before || after === undefined) return undefined;
  // What follows only has to end the key: a tracker often adds the issue's title.
  return `^${escaped(before)}(${key})${/^[A-Za-z0-9_-]/.test(after) ? escaped(after) : "(?![A-Za-z0-9_-])"}`;
}

const patternsFor = (keys: readonly string[], linkTemplate: string | undefined): Patterns => ({
  keyPattern: keys.length > 0 ? keyIn(keys) : NOT_STANDARDS + ANY_KEY,
  urlPattern: urlPatternFor(keys, linkTemplate),
});

/** Whether the URL pattern is one written here or by a preset, so a change to the keys or the address may replace it. */
function urlPatternIsOurs({ keyPattern, urlPattern, linkTemplate }: Tracker): boolean {
  if (!urlPattern || TICKET_SYSTEM_PRESETS.some((p) => p.system.urlPattern === urlPattern)) return true;
  const keys = keysOf(keyPattern);
  return keys !== null && urlPattern === urlPatternFor(keys, linkTemplate);
}

/** What to save when the project keys are changed to `keys`. */
export function changeKeys(tracker: Tracker, keys: readonly string[]): Partial<Patterns> {
  if (keysOf(tracker.keyPattern) === null) return {};
  const { keyPattern, urlPattern } = patternsFor(keys, tracker.linkTemplate);
  return urlPatternIsOurs(tracker) ? { keyPattern, urlPattern } : { keyPattern };
}

/** What to save when an issue's address is changed. The key pattern stays, and a tracker with no pattern yet gets one. */
export function changeAddress(tracker: Tracker, linkTemplate: string): Partial<Tracker> {
  const keys = keysOf(tracker.keyPattern);
  if (keys === null || !urlPatternIsOurs(tracker)) return { linkTemplate };
  const { keyPattern, urlPattern } = patternsFor(keys, linkTemplate);
  return tracker.keyPattern || tracker.urlPattern
    ? { linkTemplate, urlPattern }
    : { linkTemplate, keyPattern, urlPattern };
}

/** A tracker's line in the list: the keys it takes. */
export function trackerLine({ keyPattern, urlPattern }: Tracker): string {
  if (!keyPattern) return urlPattern ? "Addresses only" : "Needs an address or keys";
  const keys = keysOf(keyPattern);
  if (keys === null) return "Custom key pattern";
  if (keys.length === 0) return "Any project key";
  const shown = keys.slice(0, 2).map((key) => `${key}-123`);
  return keys.length > 2 ? `${shown.join(", ")}…` : shown.join(", ");
}
