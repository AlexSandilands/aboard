import { describe, expect, it } from "vitest";
import { createTestHarness } from "../test/harness.ts";
import { freeSlotsOnMachine } from "./share.ts";

// The free slots a runner sends with its heartbeat (ADR 0039), by its own limits and clock.

describe("a machine's free slots", () => {
  const noon = new Date(2026, 11, 15, 12, 0);

  it("are its limit while nothing runs, the most of any of its boards, and unknown with no store", () => {
    const one = createTestHarness({ role: "runner" }).services;
    const two = createTestHarness({ role: "runner" }).services;
    one.sail.updateEngine({ maxConcurrent: 2 });
    two.sail.updateEngine({ maxConcurrent: 4 });
    expect(freeSlotsOnMachine([{ services: one }], noon)).toBe(2);
    expect(freeSlotsOnMachine([{ services: one }, { services: two }], noon)).toBe(4);
    expect(freeSlotsOnMachine([], noon)).toBeNull();
  });

  it("are none in its quiet hours, by its own clock, or while its Sail is paused", () => {
    const services = createTestHarness({ role: "runner" }).services;
    services.sail.updateEngine({ maxConcurrent: 3, quietHours: { enabled: true, start: "11:00", end: "13:00" } });
    expect(freeSlotsOnMachine([{ services }], noon)).toBe(0);
    expect(freeSlotsOnMachine([{ services }], new Date(2026, 11, 15, 14, 0))).toBe(3);
    services.sail.setPaused(true);
    expect(freeSlotsOnMachine([{ services }], new Date(2026, 11, 15, 14, 0))).toBe(0);
  });
});
