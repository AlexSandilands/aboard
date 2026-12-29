import {
  attachmentToken,
  checkFlags,
  type CreateTaskInput,
  type PlanInput,
  type UpdateTaskInput,
} from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createRepos } from "../db/repos/index.ts";
import { AppError } from "../errors.ts";
import { TEST_JIRA } from "../test/fixtures.ts";
import { createTestHarness } from "../test/harness.ts";

const plan = (...titles: string[]): PlanInput => ({
  phases: [{ title: "Build", steps: titles.map((title) => ({ title })) }],
});

const shot = (n: number) => attachmentToken(`00000000-0000-4000-8000-00000000000${n}`);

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

  it("finds the tasks a search needs the description of, with the text around the word", () => {
    const { s, db, project } = setup();
    const add = (title: string, description: string, labels: string[] = []) =>
      s.tasks.create({ projectId: project.id, title, description, labels }).id;
    const hit = add("Slow page", "## Why\n\n- The **rate** Limit is hit every ![shot](attachment:limit) day", ["api"]);
    add("Rate limit", "the rate limit");
    add("Other", "a rate and nothing else ![limit](attachment:x)");
    const archived = add("Old", "rate limit");
    s.tasks.update(archived, { archived: true }, "user");
    expect(s.tasks.searchDescriptions("rate limit")).toEqual([
      { id: hit, excerpt: "Why The rate Limit is hit every day" },
    ]);
    expect(s.tasks.searchDescriptions('"rate limit" api #').map((h) => h.id)).toEqual([]);
    expect(s.tasks.searchDescriptions("rate limit", { includeArchived: true }).map((h) => h.id)).toContain(archived);
    // What is written like a filter is a word here: the page asks only for words.
    expect(s.tasks.searchDescriptions("rate label:api")).toEqual([]);
    const literal = add("Search", "it should take label:api as typed");
    expect(s.tasks.searchDescriptions('"label:api"').map((h) => h.id)).toEqual([literal]);
    // A number a machine gave, with a word of the description.
    const { tasks } = createRepos(db);
    tasks.update({ ...tasks.get(literal)!, number: 7, numberPrefix: "E" });
    for (const search of ["#E7 typed", "typed e7"])
      expect(s.tasks.searchDescriptions(search).map((h) => h.id)).toEqual([literal]);
    expect(s.tasks.searchDescriptions("#F7 typed")).toEqual([]);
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

  it("adds a move's reason to the status event without letting it override the move", () => {
    const { s, project } = setup();
    const task = s.tasks.create({ projectId: project.id, title: "T", plan: plan("a") });
    s.tasks.move(task.id, { status: "review" }, "github", { mergedPr: "acme/app#1", from: "x", to: "y" });
    expect(s.tasks.detail(task.id).events.at(-1)?.payload).toEqual({
      mergedPr: "acme/app#1",
      from: "planned",
      to: "review",
    });
  });

  it("derives progress, step statuses and current step in summaries", () => {
    const { s, project } = setup();
    const task = s.tasks.create({
      projectId: project.id,
      title: "T",
      description: `The bug: ${shot(3)}`,
      plan: {
        phases: [
          {
            title: "One",
            steps: [
              { title: "a", status: "done", notes: `Before: ${shot(1)}` },
              { title: "b", status: "skipped" },
            ],
          },
          {
            title: "Two",
            steps: [
              { title: "c", notes: `${shot(1)} ${shot(2)}` },
              { title: "d", status: "blocked" },
            ],
          },
        ],
      },
    });
    const summary = s.tasks.summary(task.id);
    expect(summary.progress).toEqual({ done: 2, total: 4 });
    expect(summary.stepStatuses).toEqual(["done", "skipped", "todo", "blocked"]);
    expect(summary.currentStep).toMatchObject({ title: "d", index: "2.2", phaseTitle: "Two" });
    expect(summary.attention.map((a) => a.kind)).toEqual(["blocked_step"]);
    // The image in the description is the bug, not a capture of the change.
    expect(summary.screenshots).toBe(2);
  });

  it("reorders within a column and appends to the end on status change", () => {
    const { s, project } = setup();
    const ids = ["a", "b", "c"].map((title) => s.tasks.create({ projectId: project.id, title, plan: plan("x") }).id);
    const [a, b, c] = ids as [string, string, string];
    const column = () => s.tasks.summaries({ projectId: project.id, status: "planned" }).map((t) => t.title);
    expect(column()).toEqual(["a", "b", "c"]);

    s.tasks.move(c, { beforeId: a }, "user");
    expect(column()).toEqual(["c", "a", "b"]);
    s.tasks.move(c, { afterId: a }, "user");
    expect(column()).toEqual(["a", "c", "b"]);

    const target = s.tasks.create({ projectId: project.id, title: "existing", plan: plan("x") });
    s.tasks.move(target.id, { status: "review" }, "user");
    s.tasks.move(b, { status: "review" }, "user");
    expect(s.tasks.summaries({ projectId: project.id, status: "review" }).map((t) => t.title)).toEqual([
      "existing",
      "b",
    ]);

    s.tasks.move(a, { status: "review", beforeId: target.id }, "user");
    expect(s.tasks.summaries({ projectId: project.id, status: "review" }).map((t) => t.title)).toEqual([
      "a",
      "existing",
      "b",
    ]);
    expectCode(() => s.tasks.move(c, { beforeId: "nope" }, "user"), "VALIDATION");
  });

  it("matches queries on title, description, #number and ticket keys", () => {
    const { s, project } = setup();
    s.settings.update({ ticketSystems: [TEST_JIRA] });
    const one = s.tasks.create({ projectId: project.id, title: "Fix login", description: "OAuth callback" });
    const two = s.tasks.create({ projectId: project.id, title: "Other", links: [{ value: "PAY-77" }] });
    const titles = (query: string) => s.tasks.summaries({ query }).map((t) => t.title);
    expect(titles("LOGIN")).toEqual(["Fix login"]);
    expect(titles("oauth")).toEqual(["Fix login"]);
    expect(titles(`#${two.number}`)).toEqual(["Other"]);
    expect(titles("pay-77")).toEqual(["Other"]);
    expect(one.id).toBeTruthy();
  });

  it("links ticket keys in the title on create and rename, but not keys only in the description", () => {
    const { s, project } = setup();
    s.settings.update({ ticketSystems: [TEST_JIRA] });
    const jiraKeys = (id: string) => s.tasks.detail(id).links.flatMap((l) => (l.kind === "ticket" ? [l.ref.key] : []));
    const backlog = s.tasks.create({ projectId: project.id, title: "CORE-1245 Fix login", actor: "agent" });
    const planned = s.tasks.create({
      projectId: project.id,
      title: "Fix PAY-7 (UTF-8)",
      description: "See OPS-9",
      plan: plan("a"),
      links: [{ value: "PAY-7" }],
    });
    expect(jiraKeys(backlog.id)).toEqual(["CORE-1245"]);
    expect(backlog.events.find((e) => e.type === "link_added")).toMatchObject({ actor: "agent" });
    expect(jiraKeys(planned.id)).toEqual(["PAY-7"]);

    s.tasks.update(backlog.id, { title: "CORE-1245 and CORE-1246 Fix login" }, "agent");
    s.tasks.update(backlog.id, { title: "CORE-1245 and CORE-1246: fix login" }, "agent");
    expect(jiraKeys(backlog.id)).toEqual(["CORE-1245", "CORE-1246"]);
    expect(s.tasks.detail(backlog.id).events.filter((e) => e.type === "link_added")).toHaveLength(2);
  });

  it("on rename, removes auto links whose key left the title, keeps explicit ones and doesn't re-add removed ones", () => {
    const { s, project } = setup();
    s.settings.update({ ticketSystems: [TEST_JIRA] });
    const keys = (id: string) => s.tasks.detail(id).links.flatMap((l) => (l.kind === "ticket" ? [l.ref.key] : []));
    const task = s.tasks.create({
      projectId: project.id,
      title: "CORE-1 and CORE-2 Fix login",
      links: [{ value: "CORE-2" }],
    });
    expect(keys(task.id)).toEqual(["CORE-2", "CORE-1"]);

    // CORE-1 was linked by the board, CORE-2 on request: only the first goes with its key.
    s.tasks.update(task.id, { title: "Fix login" }, "agent");
    expect(keys(task.id)).toEqual(["CORE-2"]);
    const removed = s.tasks.detail(task.id).events.find((e) => e.type === "link_removed");
    expect(removed).toMatchObject({ actor: "agent", payload: { auto: true } });

    // A link removed by hand stays removed while its key stays in the title.
    s.tasks.update(task.id, { title: "CORE-3 Fix login" }, "agent");
    const three = s.tasks.detail(task.id).links.find((l) => l.kind === "ticket" && l.ref.key === "CORE-3")!;
    s.links.remove(three.id, "user");
    s.tasks.update(task.id, { title: "CORE-3 Fix the login page" }, "agent");
    expect(keys(task.id)).toEqual(["CORE-2"]);
  });

  it("a ticket linked on request after the board linked it stays when the title changes", () => {
    const { s, project } = setup();
    s.settings.update({ ticketSystems: [TEST_JIRA] });
    const task = s.tasks.create({ projectId: project.id, title: "CORE-1 Fix login" });
    s.links.add(task.id, { value: "CORE-1" }, "agent");
    s.tasks.update(task.id, { title: "Fix login" }, "agent");
    expect(s.tasks.detail(task.id).links.map((l) => l.kind)).toEqual(["ticket"]);
  });

  it("unlink removes a link by key, URL or id, and refuses one the task doesn't have", () => {
    const { s, project } = setup();
    s.settings.update({ ticketSystems: [TEST_JIRA] });
    const task = s.tasks.create({
      projectId: project.id,
      title: "CORE-1 Fix login",
      links: [{ value: "https://example.com/spec" }, { value: "https://github.com/acme/app/pull/3" }],
    });
    const ticket = s.tasks.detail(task.id).links.find((l) => l.kind === "ticket")!;
    expect(s.links.unlink(task.id, "core-1", "agent").id).toBe(ticket.id);
    expect(s.links.unlink(task.id, "https://example.com/spec", "agent").kind).toBe("url");
    const pr = s.tasks.detail(task.id).links.find((l) => l.kind === "pr")!;
    expect(s.links.unlink(task.id, pr.id, "agent").kind).toBe("pr");
    expect(s.tasks.detail(task.id).links).toEqual([]);
    expect(s.tasks.detail(task.id).events.filter((e) => e.type === "link_removed")).toHaveLength(3);
    expectCode(() => s.links.unlink(task.id, "CORE-1", "agent"), "NOT_FOUND");
  });

  it("links title keys only for systems that ask for it, and none without a system", () => {
    const { s, project } = setup();
    const keys = (id: string) => s.tasks.detail(id).links.flatMap((l) => (l.kind === "ticket" ? [l.ref.key] : []));
    expect(keys(s.tasks.create({ projectId: project.id, title: "M0-1 Project skeleton" }).id)).toEqual([]);
    s.settings.update({ ticketSystems: [{ ...TEST_JIRA, autoLink: false }] });
    expect(keys(s.tasks.create({ projectId: project.id, title: "CORE-1 Fix login" }).id)).toEqual([]);
    expect(() => s.tasks.create({ projectId: project.id, title: "T", links: [{ value: "OPS-1" }] })).not.toThrow();
  });

  it("archives via update and records lastNote", () => {
    const { s, project } = setup();
    const task = s.tasks.create({ projectId: project.id, title: "T" });
    s.tasks.addNote(task.id, "first", "agent");
    s.tasks.addNote(task.id, "handover: tests next", "agent");
    expect(s.tasks.summary(task.id).lastNote).toMatchObject({ text: "handover: tests next", actor: "agent" });
    s.tasks.update(task.id, { archived: true }, "user");
    expect(s.board.snapshot().tasks).toHaveLength(0);
    expect(s.tasks.summaries({ includeArchived: true })).toHaveLength(1);
  });

  it("keeps a task's own PR reviewers until it goes back to following Review PRs", () => {
    const { s, project } = setup();
    const task = s.tasks.create({ projectId: project.id, title: "T" });
    expect(s.tasks.summary(task.id).prReviewers).toBeNull();
    s.tasks.update(task.id, { prReviewers: { count: 3 } }, "user");
    expect(s.tasks.summary(task.id).prReviewers).toEqual({ count: 3 });
    const models = { models: [{ tier: "deep" as const }, { provider: "codex" as const, model: "gpt-5.5" }] };
    s.tasks.update(task.id, { prReviewers: models }, "user");
    expect(s.tasks.summary(task.id).prReviewers).toEqual(models);
    s.tasks.update(task.id, { prReviewers: null }, "user");
    expect(s.tasks.summary(task.id).prReviewers).toBeNull();
    const epic = s.tasks.create({ projectId: project.id, title: "E", kind: "epic" });
    expectCode(() => s.tasks.update(epic.id, { prReviewers: { count: 2 } }, "user"), "VALIDATION");
  });

  it("changes only the operation models named, logs the change once, and keeps none on an epic", () => {
    const { s, project } = setup();
    const task = s.tasks.create({ projectId: project.id, title: "T" });
    expect(s.tasks.summary(task.id).operationModels).toEqual({});
    s.tasks.update(
      task.id,
      { operationModels: { taskRun: { model: { tier: "deep" } }, prFix: { model: { tier: "light" } } } },
      "user",
    );
    const codex = { model: { provider: "codex" as const, model: "gpt-5.5" }, runs: "terminal" as const };
    s.tasks.update(task.id, { operationModels: { prFix: null, customTask: codex } }, "user");
    expect(s.tasks.summary(task.id).operationModels).toEqual({
      taskRun: { model: { tier: "deep" } },
      customTask: codex,
    });
    // The same models again change nothing.
    const again = s.tasks.update(task.id, { operationModels: { customTask: codex } }, "user");
    expect(again.events.filter((e) => e.type === "updated").map((e) => e.payload)).toEqual([
      { fields: ["operationModels"] },
      { fields: ["operationModels"] },
    ]);
    s.tasks.update(task.id, { operationModels: null }, "user");
    expect(s.tasks.summary(task.id).operationModels).toEqual({});
    const epic = s.tasks.create({ projectId: project.id, title: "E", kind: "epic" });
    expectCode(
      () => s.tasks.update(epic.id, { operationModels: { taskRun: { model: { tier: "deep" } } } }, "user"),
      "VALIDATION",
    );
    s.tasks.update(epic.id, { operationModels: null }, "user");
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

    it("leaves an epic's tasks loose when they aren't deleted with it, and its restore doesn't take them back", () => {
      const { s, project } = setup();
      const epic = s.tasks.create({ projectId: project.id, title: "Epic", kind: "epic" });
      const a = s.tasks.create({ projectId: project.id, title: "A", epicId: epic.id, plan: plan("a") });
      expect(s.tasks.delete([epic.id], {}, "user")).toEqual([epic.id]);
      expect(s.tasks.summary(a.id).parent).toBeNull();
      expect(s.tasks.detail(a.id).events.at(-1)).toMatchObject({
        type: "epic_changed",
        payload: { from: epic.number, to: null, epicDeleted: true },
      });
      s.tasks.restore([epic.id], "user");
      expect(s.tasks.summary(a.id).parent).toBeNull();
      expect(s.tasks.detail(epic.id).children).toEqual([]);
    });

    it("undoes an epic deleted with its tasks from the full id list, in any order", () => {
      const { s, project } = setup();
      const epic = s.tasks.create({ projectId: project.id, title: "Epic", kind: "epic" });
      const a = s.tasks.create({ projectId: project.id, title: "A", epicId: epic.id, plan: plan("a") });
      const b = s.tasks.create({ projectId: project.id, title: "B", epicId: epic.id, plan: plan("a") });
      const deleted = s.tasks.delete([epic.id], { withTasks: true }, "user");
      expect(s.tasks.restore([epic.id, a.id, b.id], "user").sort()).toEqual(deleted.sort());
      expect(
        s.tasks
          .detail(epic.id)
          .children.map((c) => c.id)
          .sort(),
      ).toEqual([a.id, b.id].sort());
      expect(s.tasks.trash()).toEqual([]);
    });

    it("keeps an epic's task picked with it in the epic, whichever order the bulk delete lists them", () => {
      const { s, project } = setup();
      for (const order of ["epic first", "task first"]) {
        const epic = s.tasks.create({ projectId: project.id, title: `Epic ${order}`, kind: "epic" });
        const a = s.tasks.create({ projectId: project.id, title: "A", epicId: epic.id, plan: plan("a") });
        const deleted = s.tasks.delete(order === "epic first" ? [epic.id, a.id] : [a.id, epic.id], {}, "user");
        expect(s.tasks.trash().find((t) => t.id === a.id)?.withEpic).toBe(epic.number);
        s.tasks.restore(deleted, "user");
        expect(s.tasks.summary(a.id).parent?.id).toBe(epic.id);
      }
    });

    it("brings a task back loose when its epic is still in the trash", () => {
      const { s, project } = setup();
      const epic = s.tasks.create({ projectId: project.id, title: "Epic", kind: "epic" });
      const a = s.tasks.create({ projectId: project.id, title: "A", epicId: epic.id, plan: plan("a") });
      s.tasks.delete([epic.id], { withTasks: true }, "user");
      s.tasks.restore([a.id], "user");
      expect(s.tasks.summary(a.id).parent).toBeNull();
      expect(s.tasks.trash().map((t) => t.id)).toEqual([epic.id]);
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

    it("keeps the resolution of tasks closed against it and logs why the link went", () => {
      const { s, project, events } = setup();
      const resolver = s.tasks.create({ projectId: project.id, title: "Resolver" });
      const dupe = s.tasks.create({ projectId: project.id, title: "Dupe" });
      s.tasks.close(dupe.id, { resolution: "duplicate", byTaskId: resolver.id }, "user");
      events.length = 0;
      s.tasks.delete([resolver.id], {}, "user");
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "task.upserted",
          task: expect.objectContaining({ id: dupe.id, resolution: "duplicate", resolvedBy: null }),
        }),
      );
      s.tasks.purge([resolver.id], "user");
      expect(s.tasks.detail(dupe.id).events.at(-1)).toMatchObject({
        type: "resolver_deleted",
        actor: "user",
        payload: { number: resolver.number, title: "Resolver" },
      });
    });

    it("drops a deleted closed task from its resolver's list", () => {
      const { s, project, events } = setup();
      const resolver = s.tasks.create({ projectId: project.id, title: "Resolver" });
      const dupe = s.tasks.create({ projectId: project.id, title: "Dupe" });
      s.tasks.close(dupe.id, { resolution: "duplicate", byTaskId: resolver.id }, "user");
      events.length = 0;
      s.tasks.delete([dupe.id], {}, "user");
      expect(events).toContainEqual({ type: "task.detail_changed", taskId: resolver.id });
      expect(s.tasks.detail(resolver.id).resolves).toEqual([]);
      s.tasks.restore([dupe.id], "user");
      expect(s.tasks.detail(resolver.id).resolves.map((r) => r.id)).toEqual([dupe.id]);
    });
  });

  describe("close", () => {
    it("re-closing against another task refreshes the previous one, and rejects closing two tasks against each other", () => {
      const { s, project, events } = setup();
      const a = s.tasks.create({ projectId: project.id, title: "A" });
      const b = s.tasks.create({ projectId: project.id, title: "B" });
      const c = s.tasks.create({ projectId: project.id, title: "C" });
      s.tasks.close(a.id, { resolution: "duplicate", byTaskId: b.id }, "user");
      expectCode(() => s.tasks.close(b.id, { resolution: "duplicate", byTaskId: a.id }, "user"), "VALIDATION");

      events.length = 0;
      s.tasks.close(a.id, { resolution: "completed", byTaskId: c.id }, "user");
      expect(events).toContainEqual({ type: "task.detail_changed", taskId: b.id });
      expect(events).toContainEqual({ type: "task.detail_changed", taskId: c.id });
      expect(s.tasks.detail(b.id).resolves).toEqual([]);
      expect(s.tasks.detail(c.id).resolves.map((r) => r.id)).toEqual([a.id]);
    });

    it("closes an archived task without unarchiving it", () => {
      const { s, project } = setup();
      const task = s.tasks.create({ projectId: project.id, title: "Old" });
      s.tasks.update(task.id, { archived: true }, "user");
      const closed = s.tasks.close(task.id, { resolution: "wont_do" }, "user");
      expect(closed.status).toBe("done");
      expect(closed.archivedAt).not.toBeNull();
    });

    it("refreshes the resolver's detail when a closed task is renamed", () => {
      const { s, project, events } = setup();
      const original = s.tasks.create({ projectId: project.id, title: "Original" });
      const dupe = s.tasks.create({ projectId: project.id, title: "Dupe" });
      s.tasks.close(dupe.id, { resolution: "duplicate", byTaskId: original.id }, "user");
      events.length = 0;
      s.tasks.update(dupe.id, { title: "Dupe renamed" }, "user");
      expect(events).toContainEqual({ type: "task.detail_changed", taskId: original.id });
    });

    it("refreshes cards in other projects when their resolver's project is deleted", () => {
      const { s, project, events } = setup();
      const other = s.projects.create({ title: "Beta", repository: "github.com/acme/beta" });
      const original = s.tasks.create({ projectId: other.id, title: "Original" });
      const dupe = s.tasks.create({ projectId: project.id, title: "Dupe" });
      s.tasks.close(dupe.id, { resolution: "duplicate", byTaskId: original.id }, "user");
      events.length = 0;
      s.projects.delete(other.id);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "task.upserted",
          task: expect.objectContaining({ id: dupe.id, resolution: "duplicate", resolvedBy: null }),
        }),
      );

      // The other direction: deleting the closed task's project refreshes its resolver's detail.
      const keeper = s.tasks.create({ projectId: project.id, title: "Keeper" });
      const gone = s.projects.create({ title: "Gamma", repository: "github.com/acme/gamma" });
      const closed = s.tasks.create({ projectId: gone.id, title: "Closed" });
      s.tasks.close(closed.id, { resolution: "completed", byTaskId: keeper.id }, "user");
      events.length = 0;
      s.projects.delete(gone.id);
      expect(events).toContainEqual({ type: "task.detail_changed", taskId: keeper.id });
    });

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

    it("rejects a missing, unknown or self by-task, and a by-task on won't do", () => {
      const { s, project } = setup();
      const a = s.tasks.create({ projectId: project.id, title: "A" });
      const b = s.tasks.create({ projectId: project.id, title: "B" });
      expectCode(() => s.tasks.close(a.id, { resolution: "duplicate" }, "user"), "VALIDATION");
      expectCode(() => s.tasks.close(a.id, { resolution: "duplicate", byTaskId: "nope" }, "user"), "NOT_FOUND");
      expectCode(() => s.tasks.close(a.id, { resolution: "completed", byTaskId: a.id }, "user"), "VALIDATION");
      expectCode(() => s.tasks.close(a.id, { resolution: "wont_do", byTaskId: b.id }, "user"), "VALIDATION");
      expect(s.tasks.summary(a.id)).toMatchObject({ status: "backlog", resolution: null });

      const wontDo = s.tasks.close(a.id, { resolution: "wont_do" }, "user");
      expect(wontDo).toMatchObject({ status: "done", resolution: "wont_do", resolvedBy: null });
    });

    it("clears the resolution when the task leaves Done", () => {
      const { s, project, events } = setup();
      const original = s.tasks.create({ projectId: project.id, title: "Original" });
      const dupe = s.tasks.create({ projectId: project.id, title: "Dupe" });
      s.tasks.close(dupe.id, { resolution: "duplicate", byTaskId: original.id }, "user");

      events.length = 0;
      const reopened = s.tasks.move(dupe.id, { status: "backlog" }, "user");
      expect(reopened).toMatchObject({ status: "backlog", resolution: null, resolvedBy: null });
      expect(s.tasks.detail(dupe.id).events.at(-1)).toMatchObject({
        type: "status_changed",
        payload: { from: "done", to: "backlog", clearedResolution: "duplicate" },
      });
      expect(events).toContainEqual({ type: "task.detail_changed", taskId: original.id });
      expect(s.tasks.detail(original.id).resolves).toEqual([]);
    });

    it("refreshes resolved cards when the delivering task is renamed", () => {
      const { s, project, events } = setup();
      const original = s.tasks.create({ projectId: project.id, title: "Original" });
      const dupe = s.tasks.create({ projectId: project.id, title: "Dupe" });
      s.tasks.close(dupe.id, { resolution: "duplicate", byTaskId: original.id }, "user");
      events.length = 0;
      s.tasks.update(original.id, { title: "Renamed" }, "user");
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "task.upserted",
          task: expect.objectContaining({ id: dupe.id, resolvedBy: expect.objectContaining({ title: "Renamed" }) }),
        }),
      );
    });
  });
});

describe("priority, due date and the auto-merge and Sail flags", () => {
  // onCreate is empty for a field create doesn't take; an epic keeps only the cleared value.
  const fields = [
    {
      field: "priority",
      initial: false,
      onCreate: [true],
      set: true,
      clears: [false],
      epicRefused: true,
      epicAccepted: false,
    },
    {
      field: "dueDate",
      initial: null,
      onCreate: [],
      set: "2026-11-02",
      clears: [null],
      epicRefused: "2026-11-02",
      epicAccepted: null,
    },
    {
      field: "autoMerge",
      initial: null,
      onCreate: [true],
      set: true,
      clears: [false, null],
      epicRefused: false,
      epicAccepted: null,
    },
    {
      field: "mockupFirst",
      initial: false,
      onCreate: [true],
      set: true,
      clears: [false],
      epicRefused: true,
      epicAccepted: false,
    },
    {
      field: "sail",
      initial: null,
      onCreate: [true],
      set: false,
      clears: [null],
      epicRefused: false,
      epicAccepted: null,
    },
  ] as const;
  const input = (field: (typeof fields)[number]["field"], value: unknown) =>
    ({ [field]: value }) as UpdateTaskInput & CreateTaskInput;

  it.each(fields)(
    "$field starts at its default, is set on create, logs a change once and clears",
    ({ field, initial, onCreate, set, clears }) => {
      const { s, project } = setup();
      const plain = s.tasks.create({ projectId: project.id, title: "Plain" });
      expect(plain[field]).toBe(initial);
      for (const value of onCreate) {
        const created = s.tasks.create({ ...input(field, value), projectId: project.id, title: "Set" });
        expect(created[field]).toBe(value);
        expect(s.tasks.summaries().find((t) => t.id === created.id)?.[field]).toBe(value);
      }

      expect(s.tasks.update(plain.id, input(field, set), "user")[field]).toBe(set);
      const again = s.tasks.update(plain.id, input(field, set), "user");
      expect(again.events.filter((e) => e.type === "updated").map((e) => e.payload)).toEqual([{ fields: [field] }]);
      for (const value of clears) expect(s.tasks.update(plain.id, input(field, value), "user")[field]).toBe(value);
    },
  );

  it.each(fields)(
    "$field is refused on epics on create and update, while the cleared value is accepted",
    ({ field, onCreate, epicRefused, epicAccepted }) => {
      const { s, project } = setup();
      for (const value of onCreate) {
        expectCode(
          () => s.tasks.create({ ...input(field, value), projectId: project.id, title: "E", kind: "epic" }),
          "VALIDATION",
        );
      }
      const epic = s.tasks.create({ projectId: project.id, title: "E", kind: "epic" });
      expectCode(() => s.tasks.update(epic.id, input(field, epicRefused), "user"), "VALIDATION");
      expect(s.tasks.update(epic.id, input(field, epicAccepted), "user")[field]).toBe(epicAccepted);
    },
  );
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
  it("leave Backlog and go anywhere without a plan", () => {
    const { s, project } = setup();
    const task = s.tasks.create({ projectId: project.id, title: "Ask for access", manual: true });
    expect(task.manual).toBe(true);
    expect(task.status).toBe("backlog");
    for (const status of ["planned", "in_progress", "review", "done"] as const) {
      expect(s.tasks.move(task.id, { status }, "user").status).toBe(status);
    }
    expect(s.tasks.create({ projectId: project.id, title: "P", manual: true, status: "planned" }).status).toBe(
      "planned",
    );
  });

  it("let their last step be deleted outside Backlog", () => {
    const { s, project } = setup();
    const task = s.tasks.create({ projectId: project.id, title: "M", manual: true, status: "planned" });
    const detail = s.plans.setPlan(task.id, plan("only"), "user");
    s.plans.deleteStep(detail.phases[0]!.steps[0]!.id, "user");
    expect(s.tasks.detail(task.id).progress.total).toBe(0);
  });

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

  it("refuse a mockup first, and turning manual clears it", () => {
    const { s, project } = setup();
    expectCode(
      () => s.tasks.create({ projectId: project.id, title: "M", manual: true, mockupFirst: true }),
      "VALIDATION",
    );
    const task = s.tasks.create({ projectId: project.id, title: "F", mockupFirst: true });
    expect(s.tasks.update(task.id, { manual: true }, "user")).toMatchObject({ manual: true, mockupFirst: false });
    expectCode(() => s.tasks.update(task.id, { mockupFirst: true }, "user"), "VALIDATION");
  });

  it("are refused on epics, and an epic can't be made from one", () => {
    const { s, project } = setup();
    expectCode(() => s.tasks.create({ projectId: project.id, title: "E", kind: "epic", manual: true }), "VALIDATION");
    const epic = s.tasks.create({ projectId: project.id, title: "E", kind: "epic" });
    expectCode(() => s.tasks.update(epic.id, { manual: true }, "user"), "VALIDATION");
    const manual = s.tasks.create({ projectId: project.id, title: "M", manual: true });
    expect(s.tasks.makeEpic(manual.id, "user")).toBe("it is a manual task");
  });

  it("become code tasks again only in Backlog or with a plan", () => {
    const { s, project } = setup();
    const task = s.tasks.create({ projectId: project.id, title: "M", manual: true });
    s.tasks.move(task.id, { status: "in_progress" }, "user");
    expectCode(() => s.tasks.update(task.id, { manual: false }, "user"), "VALIDATION");
    s.plans.setPlan(task.id, plan("a"), "user");
    expect(s.tasks.update(task.id, { manual: false }, "user").manual).toBe(false);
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

  it("can block a code task", () => {
    const { s, project } = setup();
    const manual = s.tasks.create({ projectId: project.id, title: "Sign off", manual: true });
    const code = s.tasks.create({ projectId: project.id, title: "Ship", blockedBy: [manual.id] });
    expect(s.tasks.summary(code.id).blocked).toBe(true);
    s.tasks.move(manual.id, { status: "done" }, "user");
    expect(s.tasks.summary(code.id).blocked).toBe(false);
  });
});

describe("suggested model", () => {
  it("is set by set_plan and create, kept when omitted, logs nothing when unchanged, and cleared with null", () => {
    const { s, project } = setup();
    const created = s.tasks.create({
      projectId: project.id,
      title: "T",
      plan: { ...plan("a"), suggestedModel: { tier: "light", reason: "  " } },
    });
    expect(created.suggestedModel).toEqual({ tier: "light", reason: null });

    s.plans.setPlan(created.id, { ...plan("a", "b"), suggestedModel: { tier: "deep", reason: "Migration" } }, "agent");
    expect(s.tasks.detail(created.id).suggestedModel).toEqual({ tier: "deep", reason: "Migration" });

    s.plans.setPlan(created.id, plan("a"), "agent");
    expect(s.tasks.detail(created.id).suggestedModel).toEqual({ tier: "deep", reason: "Migration" });
    // The same suggestion again, a blank reason read as none, logs nothing.
    s.tasks.update(created.id, { suggestedModel: { tier: "light" } }, "user");
    s.tasks.update(created.id, { suggestedModel: { tier: "light", reason: "" } }, "user");
    expect(s.tasks.summary(created.id).suggestedModel).toEqual({ tier: "light", reason: null });

    const cleared = s.tasks.update(created.id, { suggestedModel: null }, "user");
    expect(cleared.suggestedModel).toBeNull();
    expect(cleared.events.filter((e) => e.type === "suggested_model_changed").map((e) => e.payload)).toEqual([
      { tier: "light", reason: null },
      { tier: "deep", reason: "Migration" },
      { tier: "light", reason: null },
      { tier: null, reason: null },
    ]);
  });

  it("round-trips the model tier settings, storing blank descriptions as none", () => {
    const { s } = setup();
    const t3 = { selection: { instanceId: "claude", model: "sonnet", options: [] }, label: "Claude Sonnet" };
    const updated = s.settings.update({
      modelTiers: {
        light: { description: "  ", t3 },
        standard: { description: "Sonnet, medium effort", t3: null },
        deep: { description: null, t3: null },
      },
    });
    expect(updated.modelTiers.light).toEqual({ description: null, t3 });
    expect(s.settings.get().modelTiers.standard.description).toBe("Sonnet, medium effort");
    // A partial update leaves the other tiers alone.
    const partial = s.settings.update({ modelTiers: { deep: { description: "Opus", t3: null } } });
    expect(partial.modelTiers).toMatchObject({ light: { t3 }, standard: { description: "Sonnet, medium effort" } });
    expect(partial.modelTiers.deep.description).toBe("Opus");
  });
});
