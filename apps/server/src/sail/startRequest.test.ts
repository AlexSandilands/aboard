import { type TaskDetail } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { asRequester } from "../services/requester.ts";
import { createTestHarness } from "../test/harness.ts";
import { asOwner } from "../test/signIn.ts";
import { createSailEngine, type SailEngine } from "./engine.ts";
import { START_REQUEST_AFTER_MS } from "./reminders.ts";

// The one notification for the tasks an agent flagged that wait for the owner's yes (ADR 0053).

const plan = { phases: [{ title: "Do", steps: [{ title: "it" }] }] };
const SOON = START_REQUEST_AFTER_MS + 1_000;

const engines: SailEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.stop();
  vi.useRealTimers();
});

function setup() {
  let later = 0;
  const h = createTestHarness({ role: "cortex" });
  const s = h.services;
  const engineOf = () => {
    const engine = createSailEngine({
      services: () => h.services,
      bus: h.bus,
      now: () => new Date(Date.now() + later),
      debounceMs: 5,
      tickMs: 1_000_000,
      log: { warn: () => {} },
    });
    engines.push(engine);
    return engine;
  };
  let engine = engineOf();
  const project = s.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
  const asAgent = <T>(fn: () => T): T => asRequester({ kind: "client", id: "agent", name: "laptop" }, fn);
  const planned = (title: string): TaskDetail =>
    asAgent(() => s.tasks.create({ projectId: project.id, title, plan, actor: "agent" }));
  const flag = (task: { id: string }) => asAgent(() => s.tasks.update(task.id, { sail: true }, "agent"));
  const yes = ({ id }: { id: string }) =>
    asOwner(() => s.tasks.update(id, { sail: true, approving: s.tasks.summary(id).gate!.version! }, "user"));
  /** The pass a change brings about at once, then one `ms` later. */
  const pass = async (ms: number) => {
    for (const wait of [0, ms]) {
      later += wait;
      await engine.pass();
      await engine.idle();
    }
  };
  const inbox = () => s.notifications.list({ kind: "start_request" }).items;
  const unread = () => inbox().flatMap((n) => (n.readAt === null ? [n.title] : []));
  const restart = () => {
    engine.stop();
    engine = engineOf();
  };
  return { s, project, asAgent, planned, flag, yes, pass, inbox, unread, restart };
}

describe("the notification for tasks that wait for a yes to start", () => {
  it("is one for 19 flags in a row, 30 seconds after the last", async () => {
    const { planned, flag, pass, inbox } = setup();
    const tasks = Array.from({ length: 19 }, (_, i) => planned(`Task ${i + 1}`));
    for (const task of tasks) {
      flag(task);
      await pass(0);
    }
    await pass(START_REQUEST_AFTER_MS - 5_000);
    expect(inbox()).toEqual([]);
    await pass(SOON);
    expect(inbox()).toMatchObject([{ title: "19 tasks wait for your yes to start", taskId: null, readAt: null }]);
    expect(inbox()[0]!.body).toBe("#1 Task 1\n#2 Task 2\n#3 Task 3\n+16 more");
    await pass(SOON * 2);
    expect(inbox()).toHaveLength(1);
  });
});
