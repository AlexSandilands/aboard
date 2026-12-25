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

type Preset = (typeof TICKET_SYSTEM_PRESETS)[number]["system"];

/** A preset's URL pattern, which takes any site, for these projects only. */
const presetPattern = (preset: Preset, keys: readonly string[]): string | undefined =>
  keys.length > 0
    ? preset.urlPattern?.replace(/\(\[A-Z\]\[[^\]]+\]\+-\\d\+\)/, () => `(${keyIn(keys)})`)
    : preset.urlPattern;

/** The project keys in a URL pattern's group, as they are written here; null when it has no such group. */
function keysInUrl(urlPattern: string | undefined): string[] | null {
  const group = /\((\(\?:[A-Z0-9_|]+\)-\\d\+|\[A-Z\]\[A-Z0-9_\]\+-\\d\+)\)/.exec(urlPattern ?? "")?.[1];
  return group ? keysOf(group) : null;
}

/** The preset a tracker's URL pattern still is, with project keys in it or without. */
const presetOf = ({ urlPattern }: Patterns): Preset | undefined =>
  TICKET_SYSTEM_PRESETS.find(
    ({ system }) =>
      urlPattern === system.urlPattern || urlPattern === presetPattern(system, keysInUrl(urlPattern) ?? []),
  )?.system;

/**
 * Where an address may end or go on, by the part of it that comes last, so `project=shop` isn't found in
 * `project=shop.eu`. A path or a route after `#` may go on with the issue's title.
 */
function endOf(linkTemplate: string): { slash: boolean; pattern: string } {
  const route = linkTemplate.slice(linkTemplate.indexOf("#") + 1);
  if (route.includes("?")) return { slash: false, pattern: "(?=[&#]|$)" };
  return { slash: true, pattern: linkTemplate.includes("#") ? "(?=[/?&]|$)" : "(?=[/?#]|$)" };
}

function addressPattern(keys: readonly string[], linkTemplate: string): string | undefined {
  const [before, ...rest] = linkTemplate.split("{key}");
  if (!before || rest.length === 0) return undefined;
  // What follows the key tells trackers on one site apart. A path's last slash doesn't: people paste it without.
  const end = endOf(linkTemplate);
  const after = end.slash ? rest.join("{key}").replace(/\/+$/, "") : rest.join("{key}");
  return `^${escaped(before)}(${keyIn(keys)})${after
    .split("{key}")
    .map(escaped)
    .join(String.raw`(?:\1)`)}${end.pattern}`;
}

/** The URL pattern for these keys and this address; undefined when neither the address nor a preset gives one. */
function urlPatternFor(tracker: Tracker, keys: readonly string[], linkTemplate: string | undefined) {
  // Until it is changed, a preset's address names nobody's site. With no address at all, a preset's pattern stays.
  const preset = linkTemplate?.trim()
    ? TICKET_SYSTEM_PRESETS.find((p) => p.system.linkTemplate === linkTemplate)?.system
    : presetOf(tracker);
  return preset ? presetPattern(preset, keys) : addressPattern(keys, linkTemplate ?? "");
}

const keyPatternFor = (keys: readonly string[]) => (keys.length > 0 ? keyIn(keys) : NOT_STANDARDS + ANY_KEY);

/**
 * The project keys of a URL pattern that was written here or by a preset; null for one written by hand. Told by the URL
 * pattern and the address alone: the key pattern can be edited on its own, and must not cut the two apart.
 */
function writtenKeys(tracker: Tracker): string[] | null {
  const keys = keysInUrl(tracker.urlPattern) ?? [];
  const ours = presetOf(tracker) || tracker.urlPattern === addressPattern(keys, tracker.linkTemplate ?? "");
  return tracker.urlPattern && ours ? keys : null;
}

/** Whether a change to the keys or the address may write the URL pattern. */
const urlPatternIsOurs = (tracker: Tracker): boolean => !tracker.urlPattern || writtenKeys(tracker) !== null;

/** What to save when the project keys are changed to `keys`. */
export function changeKeys(tracker: Tracker, keys: readonly string[]): Partial<Patterns> {
  if (keysOf(tracker.keyPattern) === null) return {};
  const keyPattern = keyPatternFor(keys);
  const urlPattern = urlPatternIsOurs(tracker) ? urlPatternFor(tracker, keys, tracker.linkTemplate) : undefined;
  return urlPattern ? { keyPattern, urlPattern } : { keyPattern };
}

/** What to save when the key pattern itself is changed: a URL pattern written here takes its keys, if it is just keys. */
export function changeKeyPattern(tracker: Tracker, keyPattern: string): Partial<Patterns> {
  const keys = keysOf(keyPattern);
  // Emptied, it stops keys being found in text; that says nothing about whose addresses are links.
  if (!keyPattern || keys === null || writtenKeys(tracker) === null) return { keyPattern };
  return { keyPattern, urlPattern: urlPatternFor(tracker, keys, tracker.linkTemplate) };
}

/** What to save when an issue's address is changed. The key pattern stays, and a tracker with no pattern yet gets one. */
export function changeAddress(tracker: Tracker, linkTemplate: string): Partial<Tracker> {
  // With no key pattern, or one written by hand, a URL pattern written here keeps the keys it has.
  const keys = tracker.keyPattern ? (keysOf(tracker.keyPattern) ?? writtenKeys(tracker)) : (writtenKeys(tracker) ?? []);
  if (keys === null || !urlPatternIsOurs(tracker)) return { linkTemplate };
  // One made from the old address goes with it.
  const urlPattern = urlPatternFor(tracker, keys, linkTemplate);
  return tracker.keyPattern || tracker.urlPattern
    ? { linkTemplate, urlPattern }
    : { linkTemplate, keyPattern: keyPatternFor(keys), urlPattern };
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
