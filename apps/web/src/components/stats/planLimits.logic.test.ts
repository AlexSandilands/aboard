import type { LimitWindow, ProviderLimits } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  canExpand,
  checkedAgo,
  formatReset,
  formatUsedPercent,
  limitTone,
  oldestCheck,
  tightestWindow,
  windowDetail,
  windowGroups,
  windowName,
} from "./planLimits.logic";

const now = new Date("2026-12-08T10:00:00Z");
const inMs = (ms: number) => new Date(now.getTime() + ms).toISOString();
const MIN = 60_000;
const H = 60 * MIN;

const w = (id: string, usedPercent: number, extra: Partial<LimitWindow> = {}): LimitWindow => ({
  id,
  kind: "session",
  label: id,
  group: null,
  usedPercent,
  resetsAt: null,
  note: null,
  ...extra,
});

const provider = (extra: Partial<ProviderLimits>): ProviderLimits => ({
  provider: "claude-code",
  status: "ok",
  message: null,
  checkedAt: now.toISOString(),
  windows: [],
  ...extra,
});

describe("limitTone", () => {
  it("turns amber from 75% used and red from 90%", () => {
    expect(limitTone(74.9)).toBe("ok");
    expect(limitTone(75)).toBe("warning");
    expect(limitTone(89.9)).toBe("warning");
    expect(limitTone(90)).toBe("error");
  });
});

describe("formatUsedPercent", () => {
  it("rounds to a whole percent", () => {
    expect(formatUsedPercent(34.4)).toBe("34%");
    expect(formatUsedPercent(24.8)).toBe("25%");
  });

  it("shows a sliver as <1% and keeps 100% for a window that is all used", () => {
    expect(formatUsedPercent(0)).toBe("0%");
    expect(formatUsedPercent(0.2)).toBe("<1%");
    expect(formatUsedPercent(99.7)).toBe("99%");
    expect(formatUsedPercent(100)).toBe("100%");
  });
});

describe("formatReset", () => {
  it("counts down within two days", () => {
    expect(formatReset(inMs(2 * H + 41 * MIN), now)).toBe("resets in 2h 41m");
    expect(formatReset(inMs(25 * H), now)).toBe("resets in 1d 1h");
    expect(formatReset(inMs(20 * 1000), now)).toBe("resets in 1m");
    // Just under an hour rounds up to the hour rather than reading "60m".
    expect(formatReset(inMs(59.8 * MIN), now)).toBe("resets in 1h");
  });

  it("names the day and time within a week, and the date after that", () => {
    expect(formatReset(inMs(3 * 24 * H), now, "en-US")).toMatch(/^resets Fri \d{1,2}:00\s?[AP]M$/);
    expect(formatReset(inMs(23 * 24 * H), now, "en-US")).toBe("resets Dec 31");
  });

  it("says a window with no reset time hasn't started, and one past its time resets now", () => {
    expect(formatReset(null, now)).toBe("not started");
    expect(formatReset(inMs(-MIN), now)).toBe("resets now");
  });
});

describe("windowDetail and windowName", () => {
  it("puts a window's note before its reset", () => {
    expect(windowDetail(w("extra", 25, { note: "$12.40 of $50.00", resetsAt: inMs(H) }), now)).toBe(
      "$12.40 of $50.00 · resets in 1h",
    );
    expect(windowDetail(w("five", 10, { resetsAt: inMs(H) }), now)).toBe("resets in 1h");
  });

  it("says a window with no reset time and nothing used hasn't started, and leaves a used one's reset out", () => {
    expect(windowDetail(w("five", 0), now)).toBe("not started");
    expect(windowDetail(w("extra", 25, { note: "$12.40 of $50.00" }), now)).toBe("$12.40 of $50.00");
  });

  it("names the model group when there is one", () => {
    expect(windowName({ label: "Weekly", group: "Gemini Models" })).toBe("Gemini Models · Weekly");
    expect(windowName({ label: "Weekly", group: null })).toBe("Weekly");
  });
});

describe("tightestWindow", () => {
  it("picks the window nearest its limit, the first on a tie", () => {
    expect(tightestWindow([w("a", 34), w("b", 78), w("c", 61)])?.id).toBe("b");
    expect(tightestWindow([w("a", 50), w("b", 50)])?.id).toBe("a");
    expect(tightestWindow([])).toBeNull();
  });
});

describe("windowGroups", () => {
  it("keeps the server's window order, grouped by model group in the order they first appear", () => {
    const groups = windowGroups([
      w("g5", 8, { group: "Gemini Models" }),
      w("gw", 23, { group: "Gemini Models", kind: "weekly" }),
      w("t5", 0, { group: "Claude and GPT models" }),
      w("tw", 5, { group: "Claude and GPT models", kind: "weekly" }),
    ]);
    expect(groups.map((g) => [g.group, g.windows.map((x) => x.id)])).toEqual([
      ["Gemini Models", ["g5", "gw"]],
      ["Claude and GPT models", ["t5", "tw"]],
    ]);
    expect(windowGroups([w("a", 1), w("b", 2)])).toEqual([{ group: null, windows: [w("a", 1), w("b", 2)] }]);
  });
});

describe("canExpand", () => {
  it("opens only a read provider with more than one window", () => {
    expect(canExpand(provider({ windows: [w("a", 1), w("b", 2)] }))).toBe(true);
    expect(canExpand(provider({ windows: [w("a", 1)] }))).toBe(false);
    expect(canExpand(provider({ status: "signedOut", message: "Run claude", windows: [] }))).toBe(false);
  });
});

describe("checkedAgo and oldestCheck", () => {
  it("describes the oldest read", () => {
    const old = new Date(now.getTime() - 3 * MIN).toISOString();
    expect(oldestCheck([{ checkedAt: now.toISOString() }, { checkedAt: old }])).toBe(old);
    expect(oldestCheck([])).toBeNull();
    expect(checkedAgo(old, now)).toBe("Checked 3 min ago");
    expect(checkedAgo(new Date(now.getTime() - 20_000).toISOString(), now)).toBe("Checked just now");
    expect(checkedAgo(new Date(now.getTime() - 2 * H).toISOString(), now)).toBe("Checked 2 h ago");
  });
});
