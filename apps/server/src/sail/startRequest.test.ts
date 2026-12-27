import { waitsToStart, type TaskDetail } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { asRequester } from "../services/requester.ts";
import { createTestHarness } from "../test/harness.ts";
import { asOwner } from "../test/signIn.ts";
import { createSailEngine, type SailEngine } from "./engine.ts";
import { sendReminders, START_REQUEST_AFTER_MS } from "./reminders.ts";

// The one notification for the tasks an agent flagged that wait for the owner's yes (ADR 0053).

const plan = { phases: [{ title: "Do", steps: [{ title: "it" }] }] };
const SOON = START_REQUEST_AFTER_MS + 1_000;

const engines: SailEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.stop();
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
  /** A pass `ms` from now. */
  const pass = async (ms: number) => {
    later = ms;
    await engine.pass();
    await engine.idle();
  };
  const inbox = () => s.notifications.list({ kind: "start_request" }).items;
  const unread = () => inbox().flatMap((n) => (n.readAt === null ? [n.title] : []));
  const restart = () => {
    engine.stop();
    engine = engineOf();
  };
  return { s, asAgent, planned, flag, yes, pass, inbox, unread, restart };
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

  it("asks for a pass when the 30 seconds are over, rather than waiting for the next tick", () => {
    const { s, planned, flag } = setup();
    const task = planned("One");
    flag(task);
    const asked: number[] = [];
    sendReminders(s, new Date(), undefined, (at) => asked.push(at));
    expect(asked).toEqual([Date.parse(s.tasks.summary(task.id).updatedAt) + START_REQUEST_AFTER_MS]);
  });

  it("isn't sent again for a yes to some of them, or for what isn't a change to one", async () => {
    const { s, planned, flag, yes, pass, inbox, unread, asAgent } = setup();
    const tasks = ["One", "Two", "Three"].map(planned);
    tasks.forEach(flag);
    await pass(SOON);
    yes(tasks[0]!);
    await pass(SOON * 2);
    asAgent(() => s.tasks.update(tasks[1]!.id, { labels: ["ui"] }, "agent"));
    flag(tasks[1]!);
    await pass(SOON * 3);
    expect(inbox()).toHaveLength(1);
    expect(unread()).toEqual(["3 tasks wait for your yes to start"]);
  });

  it("is sent again for one flagged later, in place of the one before", async () => {
    const { planned, flag, yes, pass, inbox, unread } = setup();
    const [one, two, three] = ["One", "Two", "Three"].map(planned) as [TaskDetail, TaskDetail, TaskDetail];
    flag(one);
    flag(two);
    await pass(SOON);
    yes(one);
    flag(three);
    await pass(SOON);
    expect(unread()).toEqual(["2 tasks wait for your yes to start"]);
    expect(inbox()).toHaveLength(2);
  });

  it("is sent again for one that changed, before or after a yes", async () => {
    const { s, planned, flag, yes, pass, inbox, unread, asAgent } = setup();
    const [one, two] = ["One", "Two"].map(planned) as [TaskDetail, TaskDetail];
    flag(one);
    flag(two);
    await pass(SOON);
    asAgent(() => s.tasks.update(one.id, { description: "More" }, "agent"));
    await pass(SOON);
    expect(inbox()).toHaveLength(2);
    yes(one);
    await pass(SOON);
    expect(inbox()).toHaveLength(2);
    asAgent(() => s.tasks.update(one.id, { description: "Something else" }, "agent"));
    expect(waitsToStart(s.tasks.summary(one.id))).toBe(true);
    await pass(SOON);
    expect(inbox()).toHaveLength(3);
    expect(unread()).toEqual(["2 tasks wait for your yes to start"]);
  });

  it("isn't sent again after a restart, nor once it was read", async () => {
    const { s, planned, flag, yes, pass, inbox, restart } = setup();
    const [one, two] = ["One", "Two"].map(planned) as [TaskDetail, TaskDetail];
    flag(one);
    flag(two);
    await pass(SOON);
    s.notifications.markAllRead();
    restart();
    await pass(SOON);
    yes(one);
    restart();
    await pass(SOON);
    expect(inbox()).toHaveLength(1);
  });

  it("is read once nothing waits, and a task that waits after that is told of anew", async () => {
    const { s, planned, flag, yes, pass, inbox, unread, asAgent } = setup();
    const [one, two] = ["One", "Two"].map(planned) as [TaskDetail, TaskDetail];
    flag(one);
    flag(two);
    await pass(SOON);
    yes(one);
    await pass(SOON);
    expect(unread()).toHaveLength(1);
    // Not started, rather than approved.
    asOwner(() => s.tasks.update(two.id, { sail: null }, "user"));
    await pass(SOON);
    expect(unread()).toEqual([]);
    asAgent(() => s.tasks.update(two.id, { sail: true }, "agent"));
    await pass(SOON);
    expect(unread()).toEqual(["1 task waits for your yes to start"]);
    expect(inbox()).toHaveLength(2);
  });

  it("is sent again for one that was turned off and flagged again while another still waits", async () => {
    const { s, planned, flag, yes, pass, inbox, unread, asAgent } = setup();
    const [one, two, three] = ["One", "Two", "Three"].map(planned) as [TaskDetail, TaskDetail, TaskDetail];
    [one, two, three].forEach(flag);
    await pass(SOON);
    s.notifications.markAllRead();
    asOwner(() => s.tasks.update(one.id, { sail: null }, "user"));
    asAgent(() => s.tasks.move(two.id, { status: "backlog" }, "agent"));
    await pass(SOON);
    await pass(SOON * 2);
    expect(inbox()).toHaveLength(1);
    expect(unread()).toEqual([]);
    flag(one);
    await pass(SOON);
    expect(unread()).toEqual(["2 tasks wait for your yes to start"]);
    asAgent(() => s.tasks.move(two.id, { status: "planned" }, "agent"));
    await pass(SOON);
    expect(unread()).toEqual(["3 tasks wait for your yes to start"]);
    // Every one it told of gone, and another in their place.
    [one, two, three].forEach(yes);
    flag(planned("Four"));
    await pass(SOON);
    expect(unread()).toEqual(["1 task waits for your yes to start"]);
    expect(inbox()).toHaveLength(4);
  });

  it("isn't sent while its group is off, and is still read then", async () => {
    const { s, planned, flag, yes, pass, inbox, unread } = setup();
    const [one, two] = ["One", "Two"].map(planned) as [TaskDetail, TaskDetail];
    flag(one);
    await pass(SOON);
    s.settings.update({ notifications: { switches: { needs_you: false } } });
    flag(two);
    await pass(SOON);
    expect(inbox()).toHaveLength(1);
    yes(one);
    yes(two);
    await pass(SOON);
    expect(unread()).toEqual([]);
  });

  it("says nothing of a flagged task in Backlog, or one the owner approved", async () => {
    const { s, planned, flag, yes, pass, inbox, asAgent } = setup();
    const [idea, approved] = ["Idea", "Approved"].map(planned) as [TaskDetail, TaskDetail];
    flag(idea);
    asAgent(() => s.tasks.move(idea.id, { status: "backlog" }, "agent"));
    flag(approved);
    yes(approved);
    await pass(SOON);
    expect(inbox()).toEqual([]);
  });
});
