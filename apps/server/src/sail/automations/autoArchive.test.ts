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
  it("archives only Done tasks past 14 days with no PR that may still be open, as sail, with a note", async () => {
    const { s, project, done, pass, archived, turnOn } = setup();
    const old = done("old");
    const open = s.tasks.create({ projectId: project.id, title: "open", plan });
    const gone = done("gone");
    s.tasks.update(gone.id, { archived: true }, "user");
    const withPr = (title: string, state: PrSnapshot["state"] | null) => {
      const task = done(title, [`https://github.com/acme/app/pull/${title.length}`]);
      const link = s.links.listByKind("pr").find((l) => l.taskId === task.id)!;
      if (state) s.links.setSnapshot(link.id, pr(state));
      return task;
    };
    const unread = withPr("PR never read", null);
    const prOpen = withPr("PR open", "open");
    const draft = withPr("PR draft", "draft");
    const merged = withPr("PR merged", "merged");
    const closed = withPr("PR closed unmerged", "closed");
    const archivedTitles = () =>
      [old, open, unread, prOpen, draft, merged, closed].filter((t) => archived(t.id)).map((t) => t.title);
    turnOn();

    await pass(13);
    expect(archivedTitles()).toEqual([]);
    await pass(15);
    expect(archivedTitles()).toEqual(["old", "PR merged", "PR closed unmerged"]);
    const events = s.tasks.detail(old.id).events;
    expect(events.find((e) => e.type === "archived")?.actor).toBe("sail");
    expect(events.find((e) => e.type === "note")).toMatchObject({
      actor: "sail",
      payload: { text: "Archived by Sail after 14 days in Done" },
    });
    // Already archived by someone else: no run for it.
    expect(s.sail.runsForTask(gone.id)).toEqual([]);
  });
});
