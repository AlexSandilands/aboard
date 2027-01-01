import { SAIL_AUTO_ARCHIVE, type PrSnapshot } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createTestHarness } from "../../test/harness.ts";
import { createSailEngine, type SailEngine } from "../engine.ts";
import { autoArchive } from "./autoArchive.ts";

const plan = { phases: [{ title: "Do", steps: [{ title: "it" }] }] };
const DAY_MS = 86_400_000;

const pr = (state: PrSnapshot["state"]): PrSnapshot => ({
  state,
  title: "Change",
  checks: "passing",
  reviewDecision: null,
  mergeable: "mergeable",
  headRef: "feat/x",
  updatedAt: null,
});

const engines: SailEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.stop();
});

function setup() {
  // The clock is ours: tasks are "done" for real now, and the engine looks at them `daysLater` days on.
  let daysLater = 0;
  const h = createTestHarness({ integrations: { automations: [autoArchive] } });
  const engine = createSailEngine({
    services: () => h.services,
    bus: h.bus,
    now: () => new Date(Date.now() + daysLater * DAY_MS),
    debounceMs: 5,
    tickMs: 1_000_000,
    log: { warn: () => {} },
  });
  engines.push(engine);
  const s = h.services;
  const project = s.projects.create({ title: "Alpha", repository: "github.com/acme/app" });
  const done = (title = "Done one", links: string[] = []) => {
    const task = s.tasks.create({ projectId: project.id, title, plan, links: links.map((value) => ({ value })) });
    s.tasks.move(task.id, { status: "done" }, "agent");
    return task;
  };
  const pass = async (days: number) => {
    daysLater = days;
    await engine.pass();
    await engine.idle();
  };
  const archived = (id: string) => s.tasks.summary(id).archivedAt !== null;
  const turnOn = (config?: Record<string, unknown>) =>
    s.sail.setScope("project", project.id, SAIL_AUTO_ARCHIVE, { mode: "on", ...(config ? { config } : {}) });
  return { ...h, s, project, done, pass, archived, turnOn };
}

describe("auto-archive Done", () => {
  it("archives a task past 14 days by default, as sail, with a note", async () => {
    const { s, done, pass, archived, turnOn } = setup();
    const task = done();
    turnOn();
    await pass(15);
    expect(archived(task.id)).toBe(true);
    const events = s.tasks.detail(task.id).events;
    expect(events.find((e) => e.type === "archived")?.actor).toBe("sail");
    expect(events.find((e) => e.type === "note")).toMatchObject({
      actor: "sail",
      payload: { text: "Archived by Sail after 14 days in Done" },
    });
  });

  it("leaves younger tasks, archived tasks and tasks outside Done alone", async () => {
    const { s, project, done, pass, archived, turnOn } = setup();
    const young = done("young");
    turnOn({ days: 30 });
    const open = s.tasks.create({ projectId: project.id, title: "open", plan });
    const gone = done("gone");
    s.tasks.update(gone.id, { archived: true }, "user");
    await pass(20);
    expect(archived(young.id)).toBe(false);
    expect(archived(open.id)).toBe(false);
    await pass(40);
    expect(archived(young.id)).toBe(true);
    expect(archived(open.id)).toBe(false);
    // Already archived by someone else: no run for it.
    expect(s.sail.runsForTask(gone.id)).toEqual([]);
  });

  it("waits for an open PR but not a merged or closed one", async () => {
    const { s, done, pass, archived, turnOn } = setup();
    const withPr = (n: number) => done(`pr ${n}`, [`https://github.com/acme/app/pull/${n}`]);
    const open = withPr(1);
    const merged = withPr(2);
    const closed = withPr(3);
    const unknown = withPr(4);
    const draft = withPr(5);
    for (const [task, state] of [
      [open, "open"],
      [draft, "draft"],
      [merged, "merged"],
      [closed, "closed"],
    ] as const) {
      s.links.setSnapshot(s.links.listByKind("pr").find((l) => l.taskId === task.id)!.id, pr(state));
    }
    turnOn();
    await pass(15);
    expect([open, draft, merged, closed, unknown].map((t) => archived(t.id))).toEqual([
      false,
      false,
      true,
      true,
      false,
    ]);
  });
});
