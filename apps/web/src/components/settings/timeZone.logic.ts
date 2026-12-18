import { TimeZone, resolveTimeZone } from "@repo/contracts";

export interface ZoneOption {
  value: string;
  /** The name browsers still list it by, which search finds it by too. */
  formerly?: string;
}

/** Zones that browsers list by a name that has since changed, which people look for by the new one. */
const RENAMED: Readonly<Record<string, string>> = {
  "Africa/Asmera": "Africa/Asmara",
  "America/Buenos_Aires": "America/Argentina/Buenos_Aires",
  "America/Godthab": "America/Nuuk",
  "America/Indianapolis": "America/Indiana/Indianapolis",
  "America/Louisville": "America/Kentucky/Louisville",
  "Asia/Calcutta": "Asia/Kolkata",
  "Asia/Katmandu": "Asia/Kathmandu",
  "Asia/Rangoon": "Asia/Yangon",
  "Asia/Saigon": "Asia/Ho_Chi_Minh",
  "Atlantic/Faeroe": "Atlantic/Faroe",
  "Europe/Kiev": "Europe/Kyiv",
  "Pacific/Enderbury": "Pacific/Kanton",
  "Pacific/Ponape": "Pacific/Pohnpei",
  "Pacific/Truk": "Pacific/Chuuk",
};

/** Every zone to pick from, by name. UTC comes first: browsers leave it out of their list. */
export function zoneOptions(listed: readonly string[] = Intl.supportedValuesOf("timeZone")): ZoneOption[] {
  const zones = listed
    .filter((zone) => zone !== "UTC")
    .map((zone): ZoneOption => {
      const now = RENAMED[zone];
      return now && resolveTimeZone(now) !== null ? { value: now, formerly: zone } : { value: zone };
    })
    .sort((a, b) => a.value.localeCompare(b.value));
  return [{ value: "UTC" }, ...zones.filter((zone, i) => zone.value !== zones[i - 1]?.value)];
}

/** The option for a zone, whichever of its names it is stored by; one of its own when none is listed. */
export function optionFor(options: readonly ZoneOption[], zone: string): ZoneOption {
  const resolved = resolveTimeZone(zone);
  return (
    options.find((o) => o.value === zone) ??
    options.find((o) => o.value === resolved || o.formerly === resolved) ?? { value: zone }
  );
}

const words = (text: string): string[] =>
  text
    .toLowerCase()
    .split(/[\s/_]+/)
    .filter(Boolean);

/** The options whose name has every word typed: "new york" finds America/New_York. A zone's exact name is always taken. */
export function filterZones(options: readonly ZoneOption[], query: string): ZoneOption[] {
  const wanted = words(query);
  if (wanted.length === 0) return [...options];
  const found = options.filter((option) => {
    const name = words(`${option.value} ${option.formerly ?? ""}`).join(" ");
    return wanted.every((word) => name.includes(word));
  });
  const typed = TimeZone.safeParse(query.trim()).data;
  return found.length === 0 && typed ? [optionFor(options, typed)] : found;
}

/**
 * Whether the page gives the board this browser's time zone now: while it has none, once per page, and only once the
 * server has said the page's board is open. An archived board refuses the write (code-web-astra F19).
 */
export const fillsTimeZone = ({
  unset,
  offered,
  boardState,
}: {
  unset: boolean;
  offered: boolean;
  /** The page's board as the server listed it; undefined until it has. */
  boardState: "open" | "archived" | "failed" | undefined;
}): boolean => unset && !offered && boardState === "open";
