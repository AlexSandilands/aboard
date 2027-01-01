import { afterEach, describe, expect, it, vi } from "vitest";
import { latestDue, localStamp, nextDue, type RecurringSchedule as Schedule } from "./recurring.ts";

// The tests think in Dates; the cursor is a local stamp.
const next = (schedule: Schedule, after: Date) => nextDue(schedule, localStamp(after));
const latest = (schedule: Schedule, now: Date, after: Date) => latestDue(schedule, now, localStamp(after));

// Contracts has no Node types, so the zone is switched through vitest rather than process.env.
afterEach(() => vi.unstubAllEnvs());

describe("across DST changes", () => {
  it("agrees between nextDue and latestDue on the same slot", () => {
    vi.stubEnv("TZ", "Europe/London");
    const schedule: Schedule = { kind: "weekly", days: [0], time: "01:30" };
    const after = new Date(2026, 2, 28, 12, 0);
    const slot = next(schedule, after)!;
    expect(latest(schedule, slot, after)?.getTime()).toBe(slot.getTime());
  });
});
