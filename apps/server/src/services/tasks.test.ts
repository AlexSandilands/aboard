import { checkFlags, EMPTY_TOKEN_USAGE, type PlanInput, type UpdateTaskInput } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createRepos } from "../db/repos/index.ts";
import { AppError } from "../errors.ts";
import { createTestHarness } from "../test/harness.ts";

const plan = (...titles: string[]): PlanInput => ({
  phases: [{ title: "Build", steps: titles.map((title) => ({ title })) }],
});

function setup() {
  const h = createTestHarness();
  const project = h.services.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
  return { ...h, s: h.services, project };
}

const expectCode = (fn: () => unknown, code: string) => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe(code);
    return;
  }
  throw new Error(`expected ${code}`);
};

describe("tasks", () => {
  it("lands in backlog without a plan and planned with one, numbering globally", () => {
    const { s, project } = setup();
    const backlog = s.tasks.create({ projectId: project.id, title: "Backlog" });
    const planned = s.tasks.create({ projectId: project.id, title: "Planned", plan: plan("a", "b") });
    expect(backlog.status).toBe("backlog");
    expect(planned.status).toBe("planned");
    expect(planned.number).toBe(backlog.number + 1);
    expect(s.tasks.resolveId(`#${planned.number}`)).toBe(planned.id);
    expect(s.tasks.resolveId(String(backlog.number))).toBe(backlog.id);
    expect(planned.events.map((e) => e.type)).toEqual(["created", "plan_set"]);
  });

  it("gates leaving backlog on having plan steps", () => {
    const { s, project } = setup();
    const backlog = s.tasks.create({ projectId: project.id, title: "Backlog" });
    expectCode(() => s.tasks.move(backlog.id, { status: "in_progress" }, "user"), "PLAN_REQUIRED");
    s.plans.setPlan(backlog.id, plan("first"), "agent");
    const moved = s.tasks.move(backlog.id, { status: "in_progress" }, "agent");
    expect(moved.status).toBe("in_progress");
    const detail = s.tasks.detail(backlog.id);
    expect(detail.events.at(-1)).toMatchObject({
      type: "status_changed",
      actor: "agent",
      payload: { from: "backlog", to: "in_progress" },
    });
  });
});

describe("events", () => {
  it("publishes after commit and not at all when the transaction throws", () => {
    const { s, project, events, bus } = setup();
    events.length = 0;
    let seenInsideTx = -1;
    const unsubscribe = bus.subscribe(() => {
      // When a listener runs, the write must already be visible (committed).
      seenInsideTx = s.tasks.summaries({ projectId: project.id }).length;
    });
    s.tasks.create({ projectId: project.id, title: "T", plan: plan("a") });
    unsubscribe();
    expect(seenInsideTx).toBe(1);
    expect(events.map((e) => e.type)).toEqual(["task.upserted", "task.detail_changed"]);

    events.length = 0;
    expect(() => s.tasks.create({ projectId: project.id, title: "Bad", links: [{ value: "not a link" }] })).toThrow(
      "Not a recognisable link",
    );
    expect(events).toEqual([]);
    expect(s.tasks.summaries({ projectId: project.id })).toHaveLength(1);
  });

  it("cascades project delete with task.deleted events", () => {
    const { s, project, events } = setup();
    const t1 = s.tasks.create({ projectId: project.id, title: "1" });
    const t2 = s.tasks.create({ projectId: project.id, title: "2" });
    events.length = 0;
    s.projects.delete(project.id);
    expect(events).toEqual(
      expect.arrayContaining([
        { type: "task.deleted", taskId: t1.id },
        { type: "task.deleted", taskId: t2.id },
        { type: "project.deleted", projectId: project.id },
      ]),
    );
    expect(events).toHaveLength(3);
    expectCode(() => s.tasks.summary(t1.id), "NOT_FOUND");
  });

  describe("delete", () => {
    it("moves any task to the trash, archived or not, and publishes task.deleted", () => {
      const { s, project, events } = setup();
      const task = s.tasks.create({ projectId: project.id, title: "Gone", plan: plan("a") });
      events.length = 0;
      expect(s.tasks.delete([task.id], {}, "user")).toEqual([task.id]);
      expect(events).toEqual([{ type: "task.deleted", taskId: task.id }]);
      expectCode(() => s.tasks.summary(task.id), "NOT_FOUND");
      expect(s.tasks.trash()).toMatchObject([{ id: task.id, number: task.number, title: "Gone", withEpic: null }]);
    });

    it("hides a trashed task from every lookup and says it was deleted", async () => {
      const { s, project, request } = setup();
      const task = s.tasks.create({ projectId: project.id, title: "Hidden", labels: ["ui"] });
      const other = s.tasks.create({ projectId: project.id, title: "Other" });
      s.tasks.delete([task.id], {}, "user");
      expect(s.tasks.summaries().map((t) => t.id)).toEqual([other.id]);
      expect(s.tasks.summaries({ query: "Hidden" })).toEqual([]);
      expect(s.board.snapshot().tasks.map((t) => t.id)).toEqual([other.id]);
      expect(s.labels.usage()).toEqual([]);
      for (const ref of [task.id, `#${task.number}`, String(task.number)]) {
        expect(() => s.tasks.resolveId(ref)).toThrow(`Task #${task.number} was deleted`);
      }
      expect((await request(`/api/tasks/${task.number}`)).status).toBe(404);
    });

    it("hides relations with a trashed task and brings them back with it", () => {
      const { s, project, events } = setup();
      const blocker = s.tasks.create({ projectId: project.id, title: "Blocker" });
      const blocked = s.tasks.create({ projectId: project.id, title: "Blocked" });
      s.tasks.update(blocked.id, { addBlockedBy: [blocker.id] }, "user");
      events.length = 0;
      s.tasks.delete([blocker.id], {}, "user");
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "task.upserted",
          task: expect.objectContaining({ id: blocked.id, blocked: false }),
        }),
      );
      expect(s.tasks.summary(blocked.id).blockedBy).toEqual([]);
      s.tasks.restore([blocker.id], "user");
      expect(s.tasks.summary(blocked.id).blockedBy.map((t) => t.id)).toEqual([blocker.id]);
    });

    it("restores a task to the end of its lane with its plan, links and Logbook, logging both", () => {
      const { s, project, events } = setup();
      const task = s.tasks.create({
        projectId: project.id,
        title: "Back",
        plan: plan("a", "b"),
        links: [{ value: "https://example.com" }],
      });
      const later = s.tasks.create({ projectId: project.id, title: "Later", plan: plan("a") });
      s.tasks.delete([`#${task.number}`], {}, "user");
      events.length = 0;
      expect(s.tasks.restore([`#${task.number}`], "user")).toEqual([task.id]);
      expect(events).toContainEqual(
        expect.objectContaining({ type: "task.upserted", task: expect.objectContaining({ id: task.id }) }),
      );
      const detail = s.tasks.detail(task.id);
      expect(detail.status).toBe("planned");
      expect(detail.phases[0]!.steps).toHaveLength(2);
      expect(detail.links).toHaveLength(1);
      expect(detail.events.slice(-2).map((e) => e.type)).toEqual(["deleted", "restored"]);
      expect(s.tasks.summaries({ status: "planned" }).map((t) => t.id)).toEqual([later.id, task.id]);
      expect(s.tasks.trash()).toEqual([]);
      // Restoring again does nothing, and doesn't stop the others in the same call.
      const other = s.tasks.create({ projectId: project.id, title: "Other" });
      s.tasks.delete([other.id], {}, "user");
      expect(s.tasks.restore([task.id, other.id], "user")).toEqual([other.id]);
    });

    it("deletes an epic with its tasks and restores them together", () => {
      const { s, project } = setup();
      const epic = s.tasks.create({ projectId: project.id, title: "Epic", kind: "epic" });
      const a = s.tasks.create({ projectId: project.id, title: "A", epicId: epic.id, plan: plan("a") });
      const b = s.tasks.create({ projectId: project.id, title: "B", epicId: epic.id, plan: plan("a") });
      // Deleted on its own first: the epic's restore leaves it in the trash.
      s.tasks.delete([b.id], {}, "user");
      expect(s.tasks.delete([epic.id], { withTasks: true }, "user").sort()).toEqual([epic.id, a.id].sort());
      expect(s.tasks.trash().find((t) => t.id === a.id)?.withEpic).toBe(epic.number);
      expect(s.tasks.trash().find((t) => t.id === b.id)?.withEpic).toBeNull();

      expect(s.tasks.restore([epic.id], "user").sort()).toEqual([epic.id, a.id].sort());
      expect(s.tasks.detail(epic.id).children.map((c) => c.id)).toEqual([a.id]);
      expect(s.tasks.summary(a.id).parent?.id).toBe(epic.id);
      expect(s.tasks.trash().map((t) => t.id)).toEqual([b.id]);
      // A task of the epic restored on its own goes back into it while the epic is live.
      s.tasks.restore([b.id], "user");
      expect(s.tasks.summary(b.id).parent?.id).toBe(epic.id);
    });

    it("gives an epic back the tasks that went to the trash with it, and no others", () => {
      const { s, project } = setup();
      // What is deleted and then restored, of an epic and its tasks a and b; the tasks the epic has after, and the trash.
      const cases: Array<{
        delete: string[];
        withTasks?: boolean;
        /** One call after the other. */
        restore: string[][];
        inEpic: string[];
        trash: string[];
      }> = [
        { delete: ["epic"], restore: [["epic"]], inEpic: [], trash: [] },
        { delete: ["epic"], withTasks: true, restore: [["epic"]], inEpic: ["a", "b"], trash: [] },
        { delete: ["epic"], withTasks: true, restore: [["epic", "a", "b"]], inEpic: ["a", "b"], trash: [] },
        { delete: ["epic"], withTasks: true, restore: [["b", "a", "epic"]], inEpic: ["a", "b"], trash: [] },
        { delete: ["epic", "a"], restore: [["epic", "a"]], inEpic: ["a"], trash: [] },
        { delete: ["a", "epic"], restore: [["a", "epic"]], inEpic: ["a"], trash: [] },
        // Back while its epic is still in the trash: loose, and the epic's restore doesn't take it again.
        { delete: ["epic"], withTasks: true, restore: [["a"]], inEpic: [], trash: ["b", "epic"] },
        { delete: ["epic"], withTasks: true, restore: [["a"], ["epic"]], inEpic: ["b"], trash: [] },
      ];
      for (const given of cases) {
        const epic = s.tasks.create({ projectId: project.id, title: "epic", kind: "epic" });
        const make = (title: string) =>
          s.tasks.create({ projectId: project.id, title, epicId: epic.id, plan: plan("x") }).id;
        const ids: Record<string, string> = { epic: epic.id, a: make("a"), b: make("b") };
        const idsOf = (names: string[]) => names.map((name) => ids[name]!);
        const titles = (tasks: ReadonlyArray<{ title: string }>) => tasks.map((t) => t.title).sort();
        const gone = new Set(s.tasks.delete(idsOf(given.delete), { withTasks: given.withTasks ?? false }, "user"));
        // A task left behind is loose at once, and its Logbook says why.
        for (const id of idsOf(["a", "b"]).filter((task) => !gone.has(task))) {
          expect(s.tasks.summary(id).parent).toBeNull();
          expect(s.tasks.detail(id).events.at(-1)).toMatchObject({
            type: "epic_changed",
            payload: { from: epic.number, to: null, epicDeleted: true },
          });
        }
        for (const names of given.restore) s.tasks.restore(idsOf(names), "user");
        const inEpic = s.tasks.summaries().filter((t) => t.parent?.id === epic.id);
        expect({ ...given, inEpic: titles(inEpic), trash: titles(s.tasks.trash()) }).toEqual(given);
        s.tasks.purge(
          s.tasks.trash().map((t) => t.id),
          "user",
        );
      }
    });

    it("deletes several tasks in one write, and restores them all", () => {
      const { s, project, events } = setup();
      const [a, b, c] = ["A", "B", "C"].map((title) => s.tasks.create({ projectId: project.id, title }));
      events.length = 0;
      const deleted = s.tasks.delete([a!.id, `#${b!.number}`, a!.id], {}, "user");
      expect(deleted).toEqual([a!.id, b!.id]);
      expect(events.filter((e) => e.type === "task.deleted")).toHaveLength(2);
      expect(s.tasks.summaries().map((t) => t.id)).toEqual([c!.id]);
      // An unknown task in the list rolls the whole delete back.
      expectCode(() => s.tasks.delete([c!.id, "#999"], {}, "user"), "NOT_FOUND");
      expect(s.tasks.summaries().map((t) => t.id)).toEqual([c!.id]);
      expect(s.tasks.restore(deleted, "user")).toEqual(deleted);
      expect(s.tasks.summaries()).toHaveLength(3);
    });

    it("never reuses a deleted task's number, including after a purge and a project delete", () => {
      const { s, project } = setup();
      const first = s.tasks.create({ projectId: project.id, title: "One" });
      const second = s.tasks.create({ projectId: project.id, title: "Two" });
      expect([first.number, second.number]).toEqual([1, 2]);
      s.tasks.delete([second.id], {}, "user");
      expect(s.tasks.create({ projectId: project.id, title: "Three" }).number).toBe(3);
      s.tasks.purge([second.id], "user");
      expect(s.tasks.create({ projectId: project.id, title: "Four" }).number).toBe(4);

      const other = s.projects.create({ title: "Beta", repository: "github.com/acme/beta" });
      s.tasks.create({ projectId: other.id, title: "Five" });
      s.projects.delete(other.id);
      expect(s.tasks.create({ projectId: project.id, title: "Six" }).number).toBe(6);
    });
  });

  describe("purge", () => {
    it("takes the token usage of the task's sessions with it, and nobody else's", () => {
      const { s, project, db } = setup();
      const usage = createRepos(db).sessionUsage;
      const [gone, stays] = ["Gone", "Stays"].map((title) => s.tasks.create({ projectId: project.id, title }).id);
      const session = (n: number) => `${n}09f26ed-ce2f-4449-b7eb-3bb01f89f268`;
      const [own, shared, unlinked, taskless] = [1, 2, 3, 4].map(session);
      const link = (taskId: string, sessionId: string) =>
        s.links.add(taskId, { agentSession: { harness: "claude-code", sessionId, cwd: "/work" } }, "agent").id;
      link(gone!, own!);
      link(gone!, shared!);
      link(stays!, shared!);
      s.links.remove(link(stays!, unlinked!), "user");
      usage.add(
        [own!, shared!, unlinked!, taskless!].map((sessionId) => ({
          harness: "claude-code" as const,
          sessionId,
          sourceFile: `${sessionId}.jsonl`,
          day: "2026-11-10",
          model: "claude-sonnet-5-5",
          source: "transcript" as const,
          taskId: null,
          purpose: null,
          tokens: { ...EMPTY_TOKEN_USAGE, input: 10 },
          reportedCostUsd: null,
        })),
      );
      const kept = () => usage.rowsBetween("2000-01-01", "3000-01-01").map((row) => row.sessionId);
      s.tasks.delete([gone!], {}, "user");
      expect(kept()).toHaveLength(4);
      s.tasks.purge([gone!], "user");
      // The files they were read from don't last, so what goes can't be read again.
      expect(kept().sort()).toEqual([shared, unlinked, taskless]);
    });

    it("removes a trashed task with its plan, links and Logbook", () => {
      const { s, project, db } = setup();
      const task = s.tasks.create({
        projectId: project.id,
        title: "Gone",
        plan: plan("a", "b"),
        links: [{ value: "https://example.com" }],
      });
      s.tasks.addNote(task.id, "note", "user");
      expectCode(() => s.tasks.purge([task.id], "user"), "VALIDATION");
      s.tasks.delete([task.id], {}, "user");
      s.tasks.purge([task.id], "user");
      expect(s.tasks.trash()).toEqual([]);
      expectCode(() => s.tasks.restore([task.id], "user"), "NOT_FOUND");
      for (const table of ["tasks", "plan_phases", "plan_steps", "task_links", "logbook_entries"]) {
        const column = table === "tasks" ? "id" : "task_id";
        const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`).get(task.id) as { n: number };
        expect({ table, n: row.n }).toEqual({ table, n: 0 });
      }
    });

    it("purges only what has been in the trash longer than the retention setting, an epic with its tasks", () => {
      const { s, project, db } = setup();
      const old = s.tasks.create({ projectId: project.id, title: "Old" });
      const recent = s.tasks.create({ projectId: project.id, title: "Recent" });
      const epic = s.tasks.create({ projectId: project.id, title: "Epic", kind: "epic" });
      const child = s.tasks.create({ projectId: project.id, title: "Child", epicId: epic.id });
      s.tasks.delete([old.id, recent.id], {}, "user");
      s.tasks.delete([epic.id], { withTasks: true }, "user");
      s.settings.update({ trashRetentionDays: 7 });
      const age = (id: string, days: number) => {
        const at = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
        db.prepare("UPDATE tasks SET deleted_at = ? WHERE id = ?").run(at, id);
      };
      age(old.id, 8);
      age(recent.id, 6);
      age(epic.id, 10);
      age(child.id, 10);
      expect(s.tasks.purgeExpired()).toBe(3);
      expect(s.tasks.trash().map((t) => t.id)).toEqual([recent.id]);
      expect(s.tasks.purgeExpired()).toBe(0);
    });
  });

  describe("close", () => {
    it("moves a planless task to Done only through close, linking the delivering task", () => {
      const { s, project, events } = setup();
      const shipped = s.tasks.create({ projectId: project.id, title: "Shipped", plan: plan("a") });
      const backlog = s.tasks.create({ projectId: project.id, title: "Same thing" });
      expectCode(() => s.tasks.move(backlog.id, { status: "done" }, "user"), "PLAN_REQUIRED");

      events.length = 0;
      const closed = s.tasks.close(backlog.id, { resolution: "completed", byTaskId: shipped.id }, "agent");
      expect(closed).toMatchObject({
        status: "done",
        resolution: "completed",
        resolvedBy: { id: shipped.id, number: shipped.number, title: "Shipped" },
      });
      expect(closed.events.at(-1)).toMatchObject({
        type: "closed",
        actor: "agent",
        payload: { resolution: "completed", from: "backlog", byTask: shipped.number },
      });
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "task.upserted", task: expect.objectContaining({ id: backlog.id }) }),
          { type: "task.detail_changed", taskId: shipped.id },
        ]),
      );
      expect(s.tasks.detail(shipped.id).resolves).toEqual([
        { id: backlog.id, number: backlog.number, numberPrefix: "", title: "Same thing", resolution: "completed" },
      ]);
    });
  });
});

describe("when a task checks with the user", () => {
  it("keeps one of auto-merge and Mockup first on: setting either clears the other", () => {
    const { s, project } = setup();
    const { id } = s.tasks.create({ projectId: project.id, title: "Work", autoMerge: true });
    const set = (input: UpdateTaskInput) => {
      const { autoMerge, mockupFirst, events } = s.tasks.update(id, input, "user");
      return { autoMerge, mockupFirst, logged: events.findLast((e) => e.type === "updated")?.payload };
    };
    const both = { fields: ["autoMerge", "mockupFirst"] };
    expect(set({ mockupFirst: true })).toEqual({ autoMerge: null, mockupFirst: true, logged: both });
    expect(set({ autoMerge: true })).toEqual({ autoMerge: true, mockupFirst: false, logged: both });
    // The drop-down names both, so each choice leaves nothing of the one before.
    expect(set(checkFlags("mockup_first"))).toMatchObject({ autoMerge: null, mockupFirst: true });
    expect(set(checkFlags("never"))).toMatchObject({ autoMerge: true, mockupFirst: false });
    expect(set(checkFlags("before_merge"))).toMatchObject({ autoMerge: false, mockupFirst: false });
    // An agent that only knows auto-merge turns it off: that is no word on the mockup.
    set({ mockupFirst: true });
    expect(set({ autoMerge: false })).toMatchObject({ autoMerge: false, mockupFirst: true });
  });

  it("refuses both at once, and changes nothing", () => {
    const { s, project } = setup();
    const both = { autoMerge: true, mockupFirst: true };
    expectCode(() => s.tasks.create({ projectId: project.id, title: "Work", ...both }), "VALIDATION");
    const { id } = s.tasks.create({ projectId: project.id, title: "Work" });
    expectCode(() => s.tasks.update(id, both, "user"), "VALIDATION");
    expect(s.tasks.summary(id)).toMatchObject({ autoMerge: null, mockupFirst: false });
  });

  it("isn't a choice of an epic, and a task made into one loses it", () => {
    const { s, project } = setup();
    expectCode(
      () => s.tasks.create({ projectId: project.id, title: "E", kind: "epic", mockupFirst: true }),
      "VALIDATION",
    );
    for (const choice of ["never", "mockup_first"] as const) {
      const task = s.tasks.create({ projectId: project.id, title: "T", ...checkFlags(choice) });
      expect(s.tasks.makeEpic(task.id, "user")).toBeNull();
      expect(s.tasks.summary(task.id)).toMatchObject({ kind: "epic", autoMerge: null, mockupFirst: false });
    }
  });
});

describe("manual tasks", () => {
  it("refuse the Sail and auto-merge flags, and turning manual clears them", () => {
    const { s, project } = setup();
    expectCode(() => s.tasks.create({ projectId: project.id, title: "M", manual: true, sail: true }), "VALIDATION");
    expectCode(
      () => s.tasks.create({ projectId: project.id, title: "M", manual: true, autoMerge: true }),
      "VALIDATION",
    );
    const flagged = s.tasks.create({ projectId: project.id, title: "F", sail: true, autoMerge: true });
    const manual = s.tasks.update(flagged.id, { manual: true }, "user");
    expect(manual).toMatchObject({ manual: true, sail: null, autoMerge: null });
    expect(manual.events.findLast((e) => e.type === "updated")?.payload).toEqual({
      fields: ["manual", "sail", "autoMerge"],
    });
    expectCode(() => s.tasks.update(flagged.id, { sail: true }, "user"), "VALIDATION");
    expectCode(() => s.tasks.update(flagged.id, { autoMerge: true }, "user"), "VALIDATION");
  });

  it("open no review round in Review, even with auto-review on", () => {
    const { s, project } = setup();
    s.settings.update({ autoReview: true });
    const task = s.tasks.create({ projectId: project.id, title: "M", manual: true });
    s.tasks.update(task.id, { autoReview: true }, "user");
    s.tasks.move(task.id, { status: "review" }, "user");
    expect(s.reviews.list(task.id)).toHaveLength(0);
    expectCode(() => s.reviews.openRound(task.id, { trigger: "manual", actor: "user", force: true }), "VALIDATION");
  });
});
