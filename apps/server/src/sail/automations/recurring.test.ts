import { localStamp, type RecurringSchedule } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestHarness } from "../../test/harness.ts";
import { createSailEngine, type SailEngine } from "../engine.ts";
import { recurring } from "./recurring.ts";

const mondays: RecurringSchedule = { kind: "weekly", days: [1], time: "09:00" };
// 2026-10-05 is a Monday.
const at = (day: number, hour: number, minute = 0) => new Date(2026, 9, day, hour, minute);

const engines: SailEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.stop();
  vi.useRealTimers();
});

function setup() {
  // Only Date is ours: the engine's passes are called by hand.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at(5, 12));
  const h = createTestHarness({ integrations: { automations: [recurring] } });
  const s = h.services;
  const newEngine = () => {
    const engine = createSailEngine({
      services: () => h.services,
      bus: h.bus,
      debounceMs: 5,
      tickMs: 1_000_000,
      log: { warn: () => {} },
    });
    engines.push(engine);
    return engine;
  };
  const engine = newEngine();
  const project = s.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
  const bump = { taskTitle: "Bump dependencies {{date}}", labels: ["deps"] };
  const audit = { taskTitle: "Audit {{project}}", details: "Run `pnpm audit` on {{date}}" };
  const rule = (input: {
    name?: string;
    task?: typeof bump | typeof audit;
    flagSail?: boolean;
    schedule?: RecurringSchedule;
  }) =>
    s.recurring.create(project.id, {
      name: input.name ?? "Weekly bump",
      ...(input.task ?? bump),
      schedule: input.schedule ?? mondays,
      ...(input.flagSail !== undefined ? { flagSail: input.flagSail } : {}),
    });
  const pass = async (when: Date, e: SailEngine = engine) => {
    vi.setSystemTime(when);
    await e.pass();
    await e.idle();
  };
  const tasks = () => s.tasks.summaries({ projectId: project.id, includeArchived: true });
  const runs = () => s.sail.runsForProject(project.id);
  return { ...h, s, project, bump, audit, rule, pass, tasks, runs, newEngine };
}

describe("recurring tasks", () => {
  it("creates a Backlog task when a slot is due, as sail, with a note", async () => {
    const { s, rule, pass, tasks, runs } = setup();
    const r = rule({});
    await pass(at(12, 8, 59));
    expect(tasks()).toEqual([]);

    await pass(at(12, 9, 0));
    const [task] = tasks();
    expect(task).toMatchObject({ title: "Bump dependencies 2026-10-12", status: "backlog", labels: ["deps"] });
    const events = s.tasks.detail(task!.id).events;
    expect(events.find((e) => e.type === "created")?.actor).toBe("sail");
    expect(events.find((e) => e.type === "note")).toMatchObject({
      actor: "sail",
      payload: { text: "Created by Sail from recurring rule Weekly bump" },
    });
    expect(s.recurring.get(r.id)).toMatchObject({ lastTaskId: task!.id, lastDueAt: localStamp(at(12, 9)) });
    expect(runs()).toMatchObject([
      { automation: "recurring", status: "succeeded", summary: `Created #${task!.number} from "Weekly bump"` },
    ]);
  });

  it("makes a Planned task flagged for Sail when the rule's switch is on, and a Backlog one when it is off", async () => {
    const { s, rule, pass, tasks, audit } = setup();
    rule({ name: "On", task: audit, flagSail: true });
    rule({ name: "Off" });
    await pass(at(12, 9, 1));
    const on = tasks().find((t) => t.title === "Audit Alpha")!;
    expect(on).toMatchObject({ status: "planned", sail: true });
    const planned = s.tasks.detail(on.id);
    expect(planned.description).toBe("Run `pnpm audit` on 2026-10-12");
    expect(planned.phases.flatMap((p) => p.steps.map((step) => step.title))).toEqual(["Do what the details say"]);
    const off = tasks().find((t) => t.title.startsWith("Bump"))!;
    expect(off).toMatchObject({ status: "backlog", sail: null });
    expect(s.tasks.detail(off.id)).toMatchObject({ description: null, phases: [] });
  });

  it("catches up after downtime with one task, never for slots from before the rule or while it was off or paused", async () => {
    const { s, db, rule, pass, tasks, runs, newEngine } = setup();
    // Created on Monday at 12:00, after that day's 09:00 slot.
    const r = rule({});
    await pass(at(5, 13));
    expect(tasks()).toEqual([]);

    s.recurring.update(r.id, { enabled: false });
    await pass(at(12, 9, 1));
    expect(tasks()).toEqual([]);
    s.recurring.update(r.id, { enabled: true });
    await pass(at(14, 13));
    expect(tasks()).toEqual([]);

    s.sail.setPaused(true);
    await pass(at(19, 9, 1));
    s.sail.setPaused(false);
    await pass(at(20, 12));
    expect(tasks()).toEqual([]);

    // The board was down over three Mondays: October 26 to November 9.
    await pass(at(41, 10));
    expect(tasks()).toHaveLength(1);
    expect(s.recurring.get(r.id).lastDueAt).toBe(localStamp(at(40, 9)));
    expect(runs()).toHaveLength(1);

    // A fresh engine knows nothing; the run's dedupe key and the rule's own cursor both hold.
    await pass(at(41, 11), newEngine());
    expect(tasks()).toHaveLength(1);
    // Runs are history and not backed up, so a restore leaves them empty; the cursor still holds.
    db.exec("DELETE FROM sail_runs");
    const restored = newEngine();
    await pass(at(41, 12), restored);
    expect(tasks()).toHaveLength(1);
    expect(runs()).toEqual([]);

    // The next slot adds nothing while the last task is open.
    await pass(at(47, 9, 1), restored);
    expect(tasks()).toHaveLength(1);
    expect(runs()).toMatchObject([{ status: "skipped" }]);
    s.tasks.update(tasks()[0]!.id, { archived: true }, "user");
    await pass(at(54, 9, 1), restored);
    expect(tasks()).toHaveLength(2);
  });
});
