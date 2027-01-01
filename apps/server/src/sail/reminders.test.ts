import { UNSTICK_STALE_PREFIX } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createTestHarness } from "../test/harness.ts";
import { createSailEngine, type SailEngine } from "./engine.ts";

const plan = { phases: [{ title: "Do", steps: [{ title: "it" }] }] };
const HOUR_MS = 3_600_000;

const engines: SailEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.stop();
});

function setup() {
  // The clock is ours: tasks and snapshots are stamped for real now, and the engine looks `later` ms on.
  let later = 0;
  const h = createTestHarness();
  const s = h.services;
  const engine = createSailEngine({
    services: () => h.services,
    bus: h.bus,
    now: () => new Date(Date.now() + later),
    debounceMs: 5,
    tickMs: 1_000_000,
    log: { warn: () => {} },
  });
  engines.push(engine);
  const project = s.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
  const other = s.projects.create({ title: "Beta", repository: "github.com/acme/beta" });
  const working = (title = "Working", projectId = project.id) => {
    const task = s.tasks.create({ projectId, title, plan });
    s.tasks.move(task.id, { status: "in_progress" }, "agent");
    return task;
  };
  const withThread = (taskId: string, status: "input" | "working" | "approval", n = 1) => {
    s.links.add(taskId, { value: `t3code://threads/env/thread-${n}` }, "agent");
    const link = s.tasks.detail(taskId).links.at(-1)!;
    s.links.setSnapshot(link.id, { title: "T", status, lastActivityAt: new Date().toISOString() });
  };
  const pass = async (ms: number) => {
    later = ms;
    await engine.pass();
    await engine.idle();
  };
  const sent = (kind: "thread_waited" | "task_quiet" | "task_unblocked") =>
    s.notifications.list({ kind }).items.map((n) => n.title);
  const notes = (taskId: string) =>
    s.tasks
      .detail(taskId)
      .events.filter((e) => e.type === "note" && e.actor === "sail")
      .map((e) => (e.payload as { text: string }).text);
  return { ...h, s, project, other, working, withThread, pass, sent, notes };
}

describe("reminders", () => {
  describe("a quiet task", () => {
    it("tells you once the quiet period passes 24 h, and its own note doesn't end it", async () => {
      const { working, pass, sent, notes } = setup();
      const task = working();
      await pass(23 * HOUR_MS);
      expect(sent("task_quiet")).toEqual([]);
      await pass(26 * HOUR_MS);
      expect(sent("task_quiet")).toEqual([`#${task.number} has gone quiet`]);
      expect(notes(task.id)).toEqual([`${UNSTICK_STALE_PREFIX} 26h`]);
      // The Sail note isn't activity: the same quiet period is found again and dedupes.
      await pass(30 * HOUR_MS);
      expect(sent("task_quiet")).toHaveLength(1);
      expect(notes(task.id)).toHaveLength(1);
    });
  });
});
