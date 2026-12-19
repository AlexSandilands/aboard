import type { SailMachine } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { pauseDeliveryText } from "./fleet.logic";

const machine = (over: Partial<SailMachine> = {}): SailMachine => ({
  id: "m1",
  name: "engine",
  connection: "connected",
  runsSail: true,
  limits: {
    maxConcurrent: 1,
    dailyRunCap: null,
    dailySpendCapUsd: null,
    quietHours: { enabled: false, start: "22:00", end: "07:00" },
  },
  ownLimits: false,
  synced: true,
  pauseDelivered: true,
  activeRuns: 0,
  runsToday: 2,
  ...over,
});

describe("pauseDeliveryText", () => {
  it("is null once every machine has it", () => {
    expect(pauseDeliveryText([machine()], true)).toBeNull();
  });

  it("names the machines Pause Sail or Resume hasn't reached", () => {
    const waiting = [machine({ pauseDelivered: false }), machine({ id: "m2", name: "laptop", pauseDelivered: false })];
    expect(pauseDeliveryText(waiting, true)).toBe(
      "engine and laptop haven't got Pause Sail yet, so they may still start runs; it reaches them once connected.",
    );
    expect(pauseDeliveryText(waiting.slice(0, 1), false)).toBe(
      "engine hasn't heard Sail resumed yet, so it stays paused until connected.",
    );
  });

  it("ignores machines that don't run Sail", () => {
    expect(pauseDeliveryText([machine({ runsSail: false, pauseDelivered: false })], true)).toBeNull();
  });
});
