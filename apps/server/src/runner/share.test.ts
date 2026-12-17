import { FIRST_STORE } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createTestHarness } from "../test/harness.ts";
import { freeSlotsOnMachine } from "./share.ts";

// The free slots a runner sends with its heartbeat (ADR 0039), each board's store by its own limits and clock.

describe("a machine's free slots", () => {
  const noon = new Date(2026, 11, 15, 12, 0);

  it("are each store's limit while nothing runs, by board, the most of them for an older board, and unknown with no store", () => {
    const one = createTestHarness({ role: "runner" }).services;
    const two = createTestHarness({ role: "runner" }).services;
    one.sail.updateEngine({ maxConcurrent: 2 });
    two.sail.updateEngine({ maxConcurrent: 4 });
    expect(freeSlotsOnMachine([{ boardId: null, services: one }], noon)).toEqual({
      freeSlots: 2,
      byBoard: { [FIRST_STORE]: 2 },
    });
    expect(
      freeSlotsOnMachine(
        [
          { boardId: null, services: one },
          { boardId: "k3f9x2ab", services: two },
        ],
        noon,
      ),
    ).toEqual({ freeSlots: 4, byBoard: { [FIRST_STORE]: 2, k3f9x2ab: 4 } });
    expect(freeSlotsOnMachine([], noon)).toBeNull();
  });

  it("are none for a board in its quiet hours, by the machine's clock, or while its Sail is paused, whatever another has", () => {
    const services = createTestHarness({ role: "runner" }).services;
    const other = createTestHarness({ role: "runner" }).services;
    other.sail.updateEngine({ maxConcurrent: 3 });
    services.sail.updateEngine({ maxConcurrent: 3, quietHours: { enabled: true, start: "11:00", end: "13:00" } });
    const stores = [
      { boardId: null, services: other },
      { boardId: "k3f9x2ab", services },
    ];
    expect(freeSlotsOnMachine(stores, noon)?.byBoard).toEqual({ [FIRST_STORE]: 3, k3f9x2ab: 0 });
    expect(freeSlotsOnMachine(stores, new Date(2026, 11, 15, 14, 0))?.byBoard?.k3f9x2ab).toBe(3);
    services.sail.setPaused(true);
    expect(freeSlotsOnMachine(stores, new Date(2026, 11, 15, 14, 0))?.byBoard?.k3f9x2ab).toBe(0);
  });
});
