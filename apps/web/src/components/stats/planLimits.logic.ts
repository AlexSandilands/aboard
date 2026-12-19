import type { AgentHarness, LimitWindow, MachineProviders, ProviderLimits } from "@repo/contracts";

// The Plan limits section's wording and order (docs/features/plan-limits.md#the-section). The server sends windows in
// their order (by model group, then 5-hour, weekly, monthly); these keep it.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** How close a window is to its limit: amber from 75% used, red from 90%. */
export type LimitTone = "ok" | "warning" | "error";

export function limitTone(usedPercent: number): LimitTone {
  if (usedPercent >= 90) return "error";
  if (usedPercent >= 75) return "warning";
  return "ok";
}

/** "34%". A sliver shows as "<1%" rather than 0, and only a window that is all used says 100%. */
export function formatUsedPercent(usedPercent: number): string {
  if (usedPercent <= 0) return "0%";
  if (usedPercent < 1) return "<1%";
  return `${usedPercent >= 100 ? 100 : Math.min(Math.round(usedPercent), 99)}%`;
}

/**
 * When a window starts over: "resets in 2h 41m" within two days, "resets Fri 9:50" within a week, "resets Jan 1" after
 * that. A window with no reset time hasn't started (nothing used in it yet), and one whose time has passed is about to.
 */
export function formatReset(resetsAt: string | null, now: Date, locale?: string): string {
  if (resetsAt === null) return "not started";
  const at = new Date(resetsAt);
  const ms = at.getTime() - now.getTime();
  if (ms <= 0) return "resets now";
  if (ms < 2 * DAY) {
    const total = Math.max(1, Math.round(ms / MINUTE));
    const days = Math.floor(total / (24 * 60));
    const hours = Math.floor((total % (24 * 60)) / 60);
    const minutes = total % 60;
    const parts = [days ? `${days}d` : "", hours ? `${hours}h` : "", minutes ? `${minutes}m` : ""];
    return `resets in ${parts.filter(Boolean).join(" ")}`;
  }
  if (ms < 7 * DAY) {
    const day = at.toLocaleDateString(locale, { weekday: "short" });
    return `resets ${day} ${at.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" })}`;
  }
  return `resets ${at.toLocaleDateString(locale, { month: "short", day: "numeric" })}`;
}

/**
 * What a window's row says after its %: its note ("$12.40 of $50.00") and its reset. With no reset time, a window
 * with nothing used hasn't started; one already in use is a window the CLI gives no reset for (extra usage), so it says
 * nothing about one.
 */
export function windowDetail(window: LimitWindow, now: Date, locale?: string): string {
  const reset = window.resetsAt === null && window.usedPercent > 0 ? null : formatReset(window.resetsAt, now, locale);
  return [window.note, reset].filter(Boolean).join(" · ");
}

/** A window's name in a provider's one-line summary, with its model group when it has one. */
export function windowName(window: Pick<LimitWindow, "label" | "group">): string {
  return window.group ? `${window.group} · ${window.label}` : window.label;
}

/** The window nearest its limit, which a provider's row shows; on a tie the first, so the shorter window. */
export function tightestWindow(windows: ReadonlyArray<LimitWindow>): LimitWindow | null {
  let tightest: LimitWindow | null = null;
  for (const window of windows) if (!tightest || window.usedPercent > tightest.usedPercent) tightest = window;
  return tightest;
}

/** The windows by model group, groups in the order they first appear; a provider with no groups is one null group. */
export function windowGroups(
  windows: ReadonlyArray<LimitWindow>,
): Array<{ group: string | null; windows: LimitWindow[] }> {
  const groups: Array<{ group: string | null; windows: LimitWindow[] }> = [];
  for (const window of windows) {
    const found = groups.find((g) => g.group === window.group);
    if (found) found.windows.push(window);
    else groups.push({ group: window.group, windows: [window] });
  }
  return groups;
}

/** Whether a provider's row opens: only a read provider with more than its one-line summary to show. */
export const canExpand = (limits: ProviderLimits): boolean => limits.status === "ok" && limits.windows.length > 1;

/** The oldest read among the providers, which "Checked … ago" describes; null when there are none. */
export function oldestCheck(providers: ReadonlyArray<Pick<ProviderLimits, "checkedAt">>): string | null {
  let oldest: string | null = null;
  for (const { checkedAt } of providers) if (oldest === null || checkedAt < oldest) oldest = checkedAt;
  return oldest;
}

/** "just now", "3 min ago", "2 h ago", "3 days ago". */
function ago(at: string, now: Date): string {
  const ms = now.getTime() - new Date(at).getTime();
  if (ms < MINUTE) return "just now";
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)} min ago`;
  if (ms < 2 * DAY) return `${Math.floor(ms / HOUR)} h ago`;
  return `${Math.floor(ms / DAY)} days ago`;
}

/** "Checked just now", "Checked 3 min ago", "Checked 2 h ago". */
export function checkedAgo(checkedAt: string, now: Date): string {
  return `Checked ${ago(checkedAt, now)}`;
}

/** One machine's block in the section (docs/features/plan-limits.md#the-section). */
export interface MachineLimits {
  id: string;
  name: string;
  /** How the machine stands: the dot beside its name. */
  tone: "success" | "muted" | "warning";
  label: string;
  /** Refresh can ask it: it is connected and can read its limits, whether or not it answered last time. */
  connected: boolean;
  /** Under the name: when its limits were read, or since when they are as they were. Null while they are read. */
  line: string | null;
  /** Its providers' limits, in the board's order, or null when it has none to show (`message` says why). */
  rows: ProviderLimits[] | null;
  /** Why there are no rows: the read failed, the machine never reported them, or it can't. */
  message: string | null;
  /** The read failed, so `message` is an error, not a state. */
  failed: boolean;
  /** When the machine reads its CLIs again on Refresh, if it is waiting out its minute. */
  refreshAfter: string | null;
}

/**
 * What a machine's block shows of its limits: the last ones it reported, whether it is online or not, and when, so an
 * offline machine shows how its quota stood when it was last heard from. A read that failed says so rather than showing
 * zeros. Only the providers switched on here are listed, in that order.
 */
export function machineLimits(
  entry: MachineProviders,
  providers: ReadonlyArray<AgentHarness>,
  now: Date,
): MachineLimits {
  const { id, name } = entry.machine;
  const part = entry.report.limits;
  const read = part?.ok ? part : null;
  const rows = read ? providers.flatMap((p) => read.value.providers.filter((row) => row.provider === p)) : null;
  const checked = read && rows ? (oldestCheck(rows) ?? read.readAt) : null;
  const asOf = checked ? `Limits as of ${ago(checked, now)}.` : null;
  const base = {
    id,
    name,
    rows,
    failed: part?.ok === false,
    message: part && !part.ok ? part.error : null,
    refreshAfter: read && entry.state === "live" ? read.value.refreshAfter : null,
    connected: entry.state === "live" || entry.state === "unanswered",
  };
  switch (entry.state) {
    case "live":
      return {
        ...base,
        tone: "success",
        label: "Online",
        line: part ? checkedAgo(checked ?? part.readAt, now) : null,
      };
    case "offline":
      return {
        ...base,
        tone: "muted",
        label: "Offline",
        // The label says Offline already: the line says only since when, and how old the limits are.
        line:
          [entry.lastSeenAt ? `Since ${ago(entry.lastSeenAt, now)}.` : null, asOf].filter(Boolean).join(" ") || null,
        message: base.message ?? (part ? null : "It hasn't reported its limits yet."),
      };
    case "unanswered":
    case "needsUpdate": {
      const why = entry.error ?? `${name} didn't answer.`;
      return {
        ...base,
        tone: "warning",
        label: entry.state === "unanswered" ? "Didn't answer" : "Needs an update",
        // With limits stored, they show under why they are as of then; without, why is all there is.
        line: part ? [why, asOf].filter(Boolean).join(" ") : null,
        message: base.message ?? (part ? null : why),
        failed: base.failed || !part,
      };
    }
  }
}

/**
 * Whether Refresh has to wait: every machine it could ask read its CLIs less than a minute ago. One that didn't answer
 * has nothing to wait out, so it can always be asked again.
 */
export function refreshWaits(
  blocks: ReadonlyArray<Pick<MachineLimits, "connected" | "refreshAfter">>,
  now: Date,
): boolean {
  const asked = blocks.filter((b) => b.connected);
  return asked.length > 0 && asked.every((b) => b.refreshAfter !== null && Date.parse(b.refreshAfter) > now.getTime());
}
