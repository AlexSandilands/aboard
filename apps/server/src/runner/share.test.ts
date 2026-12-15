import { FIRST_STORE, SAIL_START_PLANNED } from "@repo/contracts";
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

  it("leave out an agent still at work in a T3 thread whose run has ended", () => {
    // A store's Sail counts as a board's does; a board's harness, as a runner's makes no tasks of its own.
    const services = createTestHarness().services;
    services.sail.updateEngine({ maxConcurrent: 2 });
    const project = services.projects.create({ title: "App", workspaceRoot: "/work/app" });
    const task = services.tasks.create({
      projectId: project.id,
      title: "Ship it",
      plan: { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] },
    });
    const threadUrl = services.links.add(
      task.id,
      { t3Thread: { environmentId: "env-1", threadId: "thread-1" } },
      "sail",
    ).url;
    const run = services.sail.record({
      automation: SAIL_START_PLANNED,
      candidate: { dedupeKey: `start:${task.id}`, summary: "start", taskId: task.id },
      dryRun: false,
    })!;
    services.sail.start(run.id);
    services.sail.update(run.id, { runner: "t3", threadUrl });
    services.sail.finish(run.id, {});
    services.tasks.move(task.id, { status: "in_progress" }, "claude");
    const link = services.tasks.summary(task.id).links.find((l) => l.kind === "t3_thread")!;
    services.links.setSnapshot(link.id, { title: "T", status: "working" });
    const soon = new Date(Date.now() + 1_000);
    expect(freeSlotsOnMachine([{ boardId: null, services }], soon)).toEqual({
      freeSlots: 1,
      byBoard: { [FIRST_STORE]: 1 },
    });
    // Once the thread is idle, its slot is free again.
    services.links.setSnapshot(link.id, { title: "T", status: "idle" });
    expect(freeSlotsOnMachine([{ boardId: null, services }], soon)?.freeSlots).toBe(2);
  });
});
