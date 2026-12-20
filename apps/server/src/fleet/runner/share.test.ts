import { FIRST_STORE, SAIL_START_PLANNED } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createTestHarness } from "../../test/harness.ts";
import { createSeenAgents, freeSlotsOnMachine, runnerAgentsAtWork } from "./share.ts";

// The free slots a runner sends with its heartbeat (ADR 0039), each board's store by its own limits and clock.

describe("a machine's free slots", () => {
  const noon = new Date(2026, 11, 15, 12, 0);

  it("are each store's limit while nothing runs, by board, the most of them for an older board, and unknown with no store", () => {
    const one = createTestHarness({ role: "runner" }).services;
    const two = createTestHarness({ role: "runner" }).services;
    one.sail.updateEngine({ maxConcurrent: 2 });
    two.sail.updateEngine({ maxConcurrent: 4 });
    expect(freeSlotsOnMachine([{ boardId: null, services: one, seen: createSeenAgents() }], noon)).toEqual({
      freeSlots: 2,
      byBoard: { [FIRST_STORE]: 2 },
    });
    expect(
      freeSlotsOnMachine(
        [
          { boardId: null, services: one, seen: createSeenAgents() },
          { boardId: "k3f9x2ab", services: two, seen: createSeenAgents() },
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
      { boardId: null, services: other, seen: createSeenAgents() },
      { boardId: "k3f9x2ab", services, seen: createSeenAgents() },
    ];
    expect(freeSlotsOnMachine(stores, noon)?.byBoard).toEqual({ [FIRST_STORE]: 3, k3f9x2ab: 0 });
    expect(freeSlotsOnMachine(stores, new Date(2026, 11, 15, 14, 0))?.byBoard?.k3f9x2ab).toBe(3);
    services.sail.setPaused(true);
    expect(freeSlotsOnMachine(stores, new Date(2026, 11, 15, 14, 0))?.byBoard?.k3f9x2ab).toBe(0);
  });

  it("leave room for a thread a run started here that is still working, though the store has none of Cortex's tasks", () => {
    const at = new Date();
    const services = createTestHarness({ role: "runner" }).services;
    services.sail.updateEngine({ maxConcurrent: 3 });
    const seen = createSeenAgents();
    const stores = [{ boardId: null, services, seen }];
    expect(freeSlotsOnMachine(stores, at)?.freeSlots).toBe(3);
    // Start planned's run for a Cortex task, adopted here as runnerWork adopts it (no task: there is no copy here), which
    // ended once its thread was up.
    const sent = services.sail.record({
      automation: SAIL_START_PLANNED,
      candidate: { dedupeKey: "start:cortex-task", summary: "start" },
      dryRun: false,
    })!;
    const run = services.sail.adopt({ ...sent, taskId: null }, services.projects.general().id);
    services.sail.settle(run.id, "succeeded", { runner: "t3", threadUrl: "t3code://threads/env-1/thread-1" });
    expect(services.tasks.summaries({})).toEqual([]);
    // Cortex asked how the thread is doing (linkStatus) after the run ended: it is working.
    const later = new Date(Date.now() + 1000);
    seen.record(
      { sessions: [], threads: [{ threadId: "thread-1", snapshot: { title: "T", status: "working" } }] },
      later,
    );
    expect(freeSlotsOnMachine(stores, later)?.freeSlots).toBe(2);
    seen.record({ sessions: [], threads: [{ threadId: "thread-1", snapshot: { title: "T", status: "idle" } }] }, later);
    expect(freeSlotsOnMachine(stores, later)?.freeSlots).toBe(3);
  });

  it("count a custom automation's agent at work here and started today, though the runner has no custom automations", () => {
    const at = new Date();
    const services = createTestHarness({ role: "runner" }).services;
    services.sail.updateEngine({ maxConcurrent: 1, dailyRunCap: 5 });
    const stores = [{ boardId: null, services, seen: createSeenAgents() }];
    const sent = services.sail.record({
      automation: "custom:abc123",
      candidate: { dedupeKey: "custom:abc123:x", summary: "Write the notes" },
      dryRun: false,
    })!;
    // Adopted as runnerWork adopts every run Cortex sends here: an agent's, whatever automation sent it.
    services.sail.adopt({ ...sent, taskId: null }, services.projects.general().id);
    expect(freeSlotsOnMachine(stores, at)).toEqual({ freeSlots: 0, byBoard: { [FIRST_STORE]: 0 } });
    expect(runnerAgentsAtWork(services, createSeenAgents(), at)).toBe(1);
    // Ended: its slot is free again, and it still counts toward the day's cap.
    services.sail.settle(sent.id, "succeeded", {});
    expect(freeSlotsOnMachine(stores, at)?.freeSlots).toBe(1);
    services.sail.updateEngine({ dailyRunCap: 1 });
    expect(freeSlotsOnMachine(stores, at)?.freeSlots).toBe(0);
  });
});
