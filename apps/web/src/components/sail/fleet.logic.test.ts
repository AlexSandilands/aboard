import type { SailMachine } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { ownNumberText, pauseDeliveryText } from "./fleet.logic";

const machine = (over: Partial<SailMachine> = {}): SailMachine => ({
  id: "m1",
  name: "engine",
  connection: "connected",
  runsSail: true,
  limits: { maxConcurrent: 1 },
  ownLimits: [],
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

describe("ownNumberText", () => {
  it("names the one machine with a number of its own, and counts several", () => {
    const own = machine({ limits: { maxConcurrent: 3 }, ownLimits: ["maxConcurrent"] });
    expect(ownNumberText([machine()])).toBeNull();
    expect(ownNumberText([machine(), own])).toBe("engine has its own number, 3");
    expect(ownNumberText([own, { ...own, id: "m2" }])).toBe("2 machines have their own number");
  });
});
