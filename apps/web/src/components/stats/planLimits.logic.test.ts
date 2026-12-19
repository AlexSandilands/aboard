import type { LimitWindow, MachineProviders, ProviderLimits } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  canExpand,
  checkedAgo,
  formatReset,
  formatUsedPercent,
  limitTone,
  machineLimits,
  oldestCheck,
  refreshWaits,
  tightestWindow,
  windowDetail,
  windowGroups,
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
    // On the hour in this machine's own zone, whatever it is (the browser's zone is what a reset is said in).
    const friday = new Date(now.getTime() + 3 * 24 * H);
    friday.setHours(9, 0, 0, 0);
    const day = friday.toLocaleDateString("en-US", { weekday: "short" });
    expect(formatReset(friday.toISOString(), now, "en-US")).toMatch(new RegExp(`^resets ${day} 9:00\\s?AM$`));
    // At noon in this machine's zone, so it is Dec 31 here whatever the zone (at UTC+14, 10:00 UTC is the next day).
    const far = new Date(2026, 11, 31, 12);
    expect(formatReset(far.toISOString(), now, "en-US")).toBe("resets Dec 31");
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

describe("machineLimits", () => {
  const machine = (
    id: string,
    state: MachineProviders["state"],
    report: MachineProviders["report"],
    extra: Partial<MachineProviders> = {},
  ): MachineProviders => ({
    machine: { id, instanceId: `i-${id}`, name: id },
    state,
    error: null,
    lastSeenAt: null,
    cliPaths: {},
    report,
    ...extra,
  });
  const limits = (rows: ProviderLimits[], readAt: string, refreshAfter: string | null = null) => ({
    limits: { ok: true as const, value: { providers: rows, refreshAfter }, readAt },
  });

  it("shows each machine's own limits: an online one as checked, an offline one as of when it last reported", () => {
    const yesterday = inMs(-26 * H);
    const online = machineLimits(
      machine("laptop", "live", limits([provider({ windows: [w("5-hour", 40)] })], inMs(-3 * MIN))),
      ["claude-code"],
      now,
    );
    const offline = machineLimits(
      machine("desk", "offline", limits([provider({ checkedAt: yesterday, windows: [w("5-hour", 95)] })], yesterday), {
        lastSeenAt: inMs(-25 * H),
      }),
      ["claude-code"],
      now,
    );
    expect(online).toMatchObject({ tone: "success", label: "Online", failed: false, message: null });
    expect(online.rows?.[0]?.windows[0]?.usedPercent).toBe(40);
    expect(online.line).toBe("Checked just now");
    expect(offline).toMatchObject({
      tone: "muted",
      label: "Offline",
      line: "Since 25 h ago. Limits as of 26 h ago.",
      message: null,
    });
    // Its last limits still show, not nothing.
    expect(offline.rows?.[0]?.windows[0]?.usedPercent).toBe(95);
  });

  it("shows why a machine's limits couldn't be read, not zeros", () => {
    const block = machineLimits(
      machine("desk", "live", { limits: { ok: false, error: "Couldn't start claude", readAt: inMs(-MIN) } }),
      ["claude-code"],
      now,
    );
    expect(block).toMatchObject({ rows: null, failed: true, message: "Couldn't start claude" });
  });

  it("says when an offline machine never reported its limits, and why one didn't answer", () => {
    expect(machineLimits(machine("desk", "offline", {}), ["claude-code"], now)).toMatchObject({
      rows: null,
      failed: false,
      message: "It hasn't reported its limits yet.",
    });
    expect(
      machineLimits(machine("desk", "unanswered", {}, { error: "desk didn't answer in 20 s." }), ["codex"], now),
    ).toMatchObject({ rows: null, failed: true, message: "desk didn't answer in 20 s.", label: "Didn't answer" });
  });

  it("keeps a machine that didn't answer showing what it last said, with why", () => {
    const block = machineLimits(
      machine("desk", "unanswered", limits([provider({ checkedAt: inMs(-2 * H) })], inMs(-2 * H)), {
        error: "desk didn't answer.",
      }),
      ["claude-code"],
      now,
    );
    expect(block.rows).toHaveLength(1);
    expect(block.line).toBe("desk didn't answer. Limits as of 2 h ago.");
  });

  it("lists only the providers switched on, in their order", () => {
    const rows = [
      provider({ provider: "codex" }),
      provider({ provider: "claude-code" }),
      provider({ provider: "antigravity" }),
    ];
    const block = machineLimits(machine("m", "live", limits(rows, now.toISOString())), ["claude-code", "codex"], now);
    expect(block.rows?.map((r) => r.provider)).toEqual(["claude-code", "codex"]);
  });

  it("holds Refresh only while every machine it can ask waits out its minute", () => {
    const soon = inMs(30_000);
    expect(
      refreshWaits(
        [
          { connected: true, refreshAfter: soon },
          { connected: false, refreshAfter: null },
        ],
        now,
      ),
    ).toBe(true);
    // A second online machine, or one that didn't answer, has no minute to wait out.
    expect(
      refreshWaits(
        [
          { connected: true, refreshAfter: soon },
          { connected: true, refreshAfter: null },
        ],
        now,
      ),
    ).toBe(false);
    expect(refreshWaits([{ connected: false, refreshAfter: null }], now)).toBe(false);
  });

  it("counts a machine that didn't answer as one Refresh can ask, not an offline one or one to update", () => {
    const of = (state: MachineProviders["state"]) => machineLimits(machine("desk", state, {}), ["claude-code"], now);
    expect([of("live"), of("unanswered"), of("offline"), of("needsUpdate")].map((b) => b.connected)).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });
});
