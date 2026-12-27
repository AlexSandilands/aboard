import { awaitingBranchMerge, epicBranchName, type PlanInput } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppError } from "../errors.ts";
import { createTestHarness } from "../test/harness.ts";
import { asOwner } from "../test/signIn.ts";

const plan = (...titles: string[]): PlanInput => ({
  phases: [{ title: "Build", steps: titles.map((title) => ({ title })) }],
});

function setup() {
  const h = createTestHarness();
  const s = h.services;
  const project = s.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
  const other = s.projects.create({ title: "Beta", repository: "github.com/acme/beta" });
  const epic = s.tasks.create({ projectId: project.id, title: "Storefront Revamp", kind: "epic" });
  const child = (title: string) => s.tasks.create({ projectId: project.id, title, epicId: epic.id, plan: plan("a") });
  return { ...h, s, project, other, epic, child };
}

afterEach(() => {
  vi.useRealTimers();
});

const expectCode = (fn: () => unknown, code: string, message?: RegExp) => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe(code);
    if (message) expect((error as AppError).message).toMatch(message);
    return;
  }
  throw new Error(`expected ${code}`);
};

describe("archiving a finished epic", () => {
  it("archives the epic with its unarchived tasks and keeps it Done", () => {
    const { s, epic, child } = setup();
    const [a, b] = [child("A"), child("B")];
    s.tasks.move(a.id, { status: "done" }, "agent");
    s.tasks.move(b.id, { status: "done" }, "agent");
    const done = s.tasks.summary(epic.id);
    expect(s.tasks.archiveFinishedEpic(epic.id, "sail")).toBe(2);
    expect(s.tasks.summary(epic.id)).toMatchObject({ status: "done", position: done.position });
    expect([epic.id, a.id, b.id].map((id) => s.tasks.summary(id).archivedAt !== null)).toEqual([true, true, true]);
  });

  it("refuses a task that isn't an epic, an archived epic, an open task and an epic that isn't Done", () => {
    const { s, epic, child } = setup();
    const a = child("A");
    expect(() => s.tasks.archiveFinishedEpic(a.id, "sail")).toThrow(/not an epic/);
    expect(() => s.tasks.archiveFinishedEpic(epic.id, "sail")).toThrow(/open tasks/);
    s.tasks.move(a.id, { status: "done" }, "agent");
    s.tasks.update(a.id, { archived: true }, "user");
    // No unarchived tasks left: Backlog by derivation, so not finished.
    expect(() => s.tasks.archiveFinishedEpic(epic.id, "sail")).toThrow(/isn't finished/);
    s.tasks.update(a.id, { archived: false }, "user");
    s.tasks.archiveFinishedEpic(epic.id, "sail");
    expect(() => s.tasks.archiveFinishedEpic(epic.id, "sail")).toThrow(/already archived/);
  });
});

describe("epics", () => {
  it("puts a child in an epic at creation and derives the epic's status from it", () => {
    const { s, epic, child } = setup();
    const a = child("A");
    expect(a.parent).toEqual({ id: epic.id, number: epic.number, numberPrefix: "", title: "Storefront Revamp" });
    expect(a.rollup).toBeNull();
    const after = s.tasks.detail(epic.id);
    expect(after.status).toBe("planned");
    expect(after.rollup).toMatchObject({ total: 1, done: 0, byStatus: { planned: 1 } });
    expect(after.children.map((c) => c.id)).toEqual([a.id]);
    expect(after.events.map((e) => e.type)).toEqual(["created", "child_added", "status_changed"]);
    expect(after.events.at(-1)?.payload).toEqual({ from: "backlog", to: "planned", fromChildren: true });
  });

  it("sits where its furthest-back open child is, and is done when every child is done or closed", () => {
    const { s, epic, child } = setup();
    s.settings.update({ autoReview: false });
    const a = child("A");
    const b = child("B");
    s.tasks.move(a.id, { status: "review" }, "agent");
    expect(s.tasks.summary(epic.id).status).toBe("planned");
    s.tasks.move(b.id, { status: "in_progress" }, "agent");
    expect(s.tasks.summary(epic.id).status).toBe("in_progress");
    s.tasks.move(b.id, { status: "done" }, "agent");
    expect(s.tasks.summary(epic.id).status).toBe("review");
    s.tasks.close(a.id, { resolution: "wont_do" }, "user");
    const done = s.tasks.summary(epic.id);
    expect(done.status).toBe("done");
    expect(done.rollup).toMatchObject({ total: 2, done: 2 });
    // Reopening a child brings the epic back.
    s.tasks.move(a.id, { status: "in_progress" }, "user");
    expect(s.tasks.summary(epic.id).status).toBe("in_progress");
  });

  it("ignores archived children and goes back to Backlog when it has none", () => {
    const { s, epic, child } = setup();
    const a = child("A");
    const b = child("B");
    s.tasks.move(b.id, { status: "done" }, "agent");
    s.tasks.update(a.id, { archived: true }, "user");
    expect(s.tasks.summary(epic.id)).toMatchObject({ status: "done", rollup: { total: 1, done: 1 } });
    s.tasks.update(b.id, { epicId: null }, "user");
    expect(s.tasks.summary(epic.id)).toMatchObject({ status: "backlog", rollup: { total: 0 } });
    // The detail still lists the archived child.
    expect(s.tasks.detail(epic.id).children.map((c) => c.id)).toEqual([a.id]);
  });

  it("attaches, moves between and detaches from epics, logging on every side", () => {
    const { s, project, epic } = setup();
    const second = s.tasks.create({ projectId: project.id, title: "Second", kind: "epic" });
    const task = s.tasks.create({ projectId: project.id, title: "Loose", plan: plan("a") });
    s.tasks.update(task.id, { epicId: `#${epic.number}` }, "agent");
    expect(s.tasks.summary(task.id).parent?.id).toBe(epic.id);
    s.tasks.update(task.id, { epicId: String(second.number) }, "agent");
    expect(s.tasks.summary(epic.id).status).toBe("backlog");
    expect(s.tasks.summary(second.id).status).toBe("planned");
    s.tasks.update(task.id, { epicId: null }, "agent");
    expect(s.tasks.summary(task.id).parent).toBeNull();
    const log = s.tasks.detail(task.id).events.filter((e) => e.type === "epic_changed");
    expect(log.map((e) => e.payload)).toEqual([
      { from: null, to: epic.number },
      { from: epic.number, to: second.number },
      { from: second.number, to: null },
    ]);
    expect(s.tasks.detail(epic.id).events.map((e) => e.type)).toEqual(
      expect.arrayContaining(["child_added", "child_removed"]),
    );
  });

  it("refuses a parent that is not an epic, is archived, or is in another project", () => {
    expect.hasAssertions();
    const { s, project, other, epic } = setup();
    const task = s.tasks.create({ projectId: project.id, title: "T" });
    const loose = s.tasks.create({ projectId: project.id, title: "Loose" });
    expectCode(() => s.tasks.update(task.id, { epicId: loose.id }, "user"), "VALIDATION", /not an epic/);
    expectCode(
      () => s.tasks.create({ projectId: other.id, title: "Elsewhere", epicId: epic.id }),
      "VALIDATION",
      /another project/,
    );
    expectCode(() => s.tasks.update(task.id, { epicId: "#999" }, "user"), "NOT_FOUND");
    s.tasks.update(epic.id, { archived: true }, "user");
    expectCode(() => s.tasks.update(task.id, { epicId: epic.id }, "user"), "VALIDATION", /archived/);
  });

  it("doesn't nest epics", () => {
    expect.hasAssertions();
    const { s, project, epic } = setup();
    expectCode(
      () => s.tasks.create({ projectId: project.id, title: "Inner", kind: "epic", epicId: epic.id }),
      "VALIDATION",
      /nest/,
    );
    const inner = s.tasks.create({ projectId: project.id, title: "Inner", kind: "epic" });
    expectCode(() => s.tasks.update(inner.id, { epicId: epic.id }, "user"), "VALIDATION", /nest/);
  });

  it("gives an epic no plan, no status moves and no reviews", () => {
    expect.hasAssertions();
    const { s, project, epic } = setup();
    expectCode(
      () => s.tasks.create({ projectId: project.id, title: "E", kind: "epic", plan: plan("a") }),
      "VALIDATION",
      /no plan/,
    );
    expectCode(() => s.plans.setPlan(epic.id, plan("a"), "agent"), "VALIDATION", /no plan/);
    expectCode(() => s.plans.addPhase(epic.id, "P", "agent"), "VALIDATION", /no plan/);
    expectCode(() => s.tasks.move(epic.id, { status: "planned" }, "user"), "VALIDATION", /follows its child/);
    expectCode(() => s.reviews.openRound(epic.id, { trigger: "manual", actor: "user" }), "VALIDATION", /epic/);
  });

  it("reorders an epic within its column", () => {
    const { s, project, epic } = setup();
    const later = s.tasks.create({ projectId: project.id, title: "Later", kind: "epic" });
    s.tasks.move(later.id, { beforeId: epic.id }, "user");
    const lane = s.tasks.summaries({ projectId: project.id, status: "backlog" }).map((t) => t.id);
    expect(lane.indexOf(later.id)).toBeLessThan(lane.indexOf(epic.id));
  });

  it("detaches a child moved to another project, unless given an epic there", () => {
    const { s, other, epic, child } = setup();
    const a = child("A");
    s.tasks.update(a.id, { projectId: other.id }, "user");
    expect(s.tasks.summary(a.id).parent).toBeNull();
    expect(s.tasks.summary(epic.id).rollup?.total).toBe(0);

    const there = s.tasks.create({ projectId: other.id, title: "There", kind: "epic" });
    const b = child("B");
    s.tasks.update(b.id, { projectId: other.id, epicId: there.id }, "user");
    expect(s.tasks.summary(b.id).parent?.id).toBe(there.id);
  });

  it("takes its children along when the epic moves to another project", () => {
    const { s, other, epic, child } = setup();
    const a = child("A");
    s.tasks.update(epic.id, { projectId: other.id }, "user");
    expect(s.tasks.summary(a.id)).toMatchObject({ projectId: other.id, parent: { id: epic.id } });
    expect(s.tasks.detail(a.id).events.at(-1)).toMatchObject({
      type: "moved_project",
      payload: { withEpic: epic.number },
    });
  });

  it("leaves children loose when the epic is deleted, and updates the epic when a child is", () => {
    const { s, epic, child } = setup();
    const a = child("A");
    const b = child("B");
    s.tasks.update(b.id, { archived: true }, "user");
    s.tasks.delete([b.id], {}, "user");
    s.tasks.purge([b.id], "user");
    expect(s.tasks.detail(epic.id).events.at(-1)).toMatchObject({
      type: "child_removed",
      payload: { deleted: true },
    });

    s.tasks.move(a.id, { status: "done" }, "user");
    s.tasks.update(epic.id, { archived: true }, "user");
    s.tasks.delete([epic.id], {}, "user");
    s.tasks.purge([epic.id], "user");
    expect(s.tasks.summary(a.id).parent).toBeNull();
    expect(s.tasks.detail(a.id).events.at(-1)).toMatchObject({
      type: "epic_changed",
      payload: { epicDeleted: true },
    });
  });

  it("doesn't move an epic to Done when its own PR merges", () => {
    const { s, epic, child } = setup();
    s.settings.update({ autoReview: false });
    const a = child("A");
    s.tasks.move(a.id, { status: "review" }, "agent");
    const link = s.links.add(epic.id, { value: "https://github.com/acme/app/pull/1" }, "agent");
    s.links.setSnapshot(link.id, {
      state: "merged",
      title: "x",
      checks: "passing",
      reviewDecision: null,
      mergeable: "mergeable",
      headRef: null,
      updatedAt: null,
    });
    expect(s.tasks.summary(epic.id).status).toBe("review");
  });

  it("refuses to archive an epic with open tasks, but not one whose tasks are all done", () => {
    const { s, epic, child } = setup();
    const a = child("A");
    expectCode(
      () => s.tasks.update(epic.id, { archived: true }, "user"),
      "VALIDATION",
      /still has open tasks \(#\d+\)/,
    );
    s.tasks.move(a.id, { status: "done" }, "user");
    expect(s.tasks.update(epic.id, { archived: true }, "user").archivedAt).not.toBeNull();
  });

  it("archives an epic with its Done tasks, and unarchiving it brings back only those", () => {
    const { s, events, epic, child } = setup();
    const a = child("A");
    const b = child("B");
    const early = child("Early");
    for (const t of [a, b, early]) s.tasks.move(t.id, { status: "done" }, "user");
    s.tasks.update(early.id, { archived: true }, "user");
    // The stamp is what ties a task to its epic, so the epic can't be archived in the same millisecond.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 1000);
    const archivedAt = (id: string) => s.tasks.summary(id).archivedAt;

    events.length = 0;
    const archived = s.tasks.update(epic.id, { archived: true }, "user");
    expect(archived.status).toBe("done");
    const published = () => events.flatMap((e) => (e.type === "task.upserted" ? [e.task.id] : []));
    expect(published()).toEqual(expect.arrayContaining([epic.id, a.id, b.id]));
    // Same stamp as the epic, and the earlier one keeps its own.
    expect(archivedAt(a.id)).toBe(archived.archivedAt);
    expect(archivedAt(b.id)).toBe(archived.archivedAt);
    expect(archivedAt(early.id)).not.toBe(archived.archivedAt);
    expect(s.tasks.detail(a.id).events.at(-1)).toMatchObject({
      type: "archived",
      payload: { withEpic: epic.number },
    });
    expect(s.tasks.summary(a.id).parent?.id).toBe(epic.id);

    events.length = 0;
    const back = s.tasks.update(epic.id, { archived: false }, "user");
    expect(back.status).toBe("done");
    expect(published()).toEqual(expect.arrayContaining([epic.id, a.id, b.id]));
    expect(archivedAt(a.id)).toBeNull();
    expect(archivedAt(b.id)).toBeNull();
    expect(archivedAt(early.id)).not.toBeNull();
    expect(s.tasks.detail(a.id).events.at(-1)).toMatchObject({
      type: "unarchived",
      payload: { withEpic: epic.number },
    });
    expect(s.tasks.summary(epic.id).rollup).toMatchObject({ total: 2, done: 2 });
  });

  it("derives an unarchived epic from the tasks it comes back to", () => {
    const { s, epic, child } = setup();
    const a = child("A");
    s.tasks.move(a.id, { status: "done" }, "user");
    s.tasks.update(epic.id, { archived: true }, "user");
    // Taken out while archived, so the epic comes back with nothing counted.
    s.tasks.update(a.id, { epicId: null }, "user");
    expect(s.tasks.update(epic.id, { archived: false }, "user").status).toBe("backlog");
  });

  it("doesn't re-derive an archived epic when a leftover task of it is archived", () => {
    const { s, db, epic, child } = setup();
    const a = child("A");
    s.tasks.move(a.id, { status: "done" }, "user");
    // What an epic archived before tasks went with it looks like: the task is unarchived, still pointing at the epic.
    db.prepare("UPDATE tasks SET archived_at = ? WHERE id = ?").run(new Date().toISOString(), epic.id);
    s.tasks.update(a.id, { archived: true }, "user");
    expect(s.tasks.summary(epic.id)).toMatchObject({ status: "done", archivedAt: expect.any(String) });
  });

  it("unarchives an archived epic when a leftover Done task of it is reopened, and re-derives it", () => {
    const { s, db, epic, child } = setup();
    const [a, early] = [child("A"), child("Early")];
    for (const t of [a, early]) s.tasks.move(t.id, { status: "done" }, "user");
    s.tasks.update(early.id, { archived: true }, "user");
    db.prepare("UPDATE tasks SET archived_at = ? WHERE id = ?").run(new Date().toISOString(), epic.id);

    s.tasks.move(a.id, { status: "planned" }, "user");
    expect(s.tasks.summary(epic.id)).toMatchObject({ status: "planned", archivedAt: null });
    expect(s.tasks.summary(early.id).archivedAt).not.toBeNull();
    expect(s.tasks.detail(epic.id).events.find((e) => e.type === "unarchived")).toMatchObject({
      payload: { becauseTask: a.number, reopened: true },
    });
  });

  it("unarchives an archived epic when a task archived with it is unarchived, leaving the others archived", async () => {
    const { s, events, epic, child, request } = setup();
    const [a, b] = [child("A"), child("B")];
    for (const t of [a, b]) s.tasks.move(t.id, { status: "done" }, "user");
    s.tasks.update(epic.id, { archived: true }, "user");

    events.length = 0;
    // Through REST, as the UI does it.
    const res = await request(`/api/tasks/${a.id}`, { method: "PATCH", json: { archived: false } });
    expect(res.status).toBe(200);
    // The board relies on this to show the epic again.
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "task.upserted",
        task: expect.objectContaining({ id: epic.id, archivedAt: null }),
      }),
    );
    expect(s.tasks.summary(epic.id)).toMatchObject({ status: "done", archivedAt: null });
    expect(s.tasks.summary(a.id).archivedAt).toBeNull();
    expect(s.tasks.summary(b.id).archivedAt).not.toBeNull();
    expect(s.tasks.summary(epic.id).rollup).toMatchObject({ total: 1, done: 1 });
    expect(s.tasks.detail(epic.id).events.find((e) => e.type === "unarchived")).toMatchObject({
      payload: { becauseTask: a.number, reopened: false },
    });
    // Reopening it afterwards moves the epic like any other.
    s.tasks.move(a.id, { status: "in_progress" }, "user");
    expect(s.tasks.summary(epic.id).status).toBe("in_progress");
  });

  it("leaves the epic unarchived, and empty in Backlog, when its only task is archived again", () => {
    const { s, epic, child } = setup();
    const a = child("A");
    s.tasks.move(a.id, { status: "done" }, "user");
    s.tasks.update(epic.id, { archived: true }, "user");
    s.tasks.update(a.id, { archived: false }, "user");
    s.tasks.update(a.id, { archived: true }, "user");
    expect(s.tasks.summary(epic.id)).toMatchObject({ status: "backlog", archivedAt: null });
  });

  it("still refuses to create a task in, or move one into, an archived epic", () => {
    const { s, project, epic, child } = setup();
    const a = child("A");
    s.tasks.move(a.id, { status: "done" }, "user");
    s.tasks.update(epic.id, { archived: true }, "user");
    const loose = s.tasks.create({ projectId: project.id, title: "Loose", plan: plan("a") });
    expectCode(
      () => s.tasks.create({ projectId: project.id, title: "New", epicId: epic.id, plan: plan("a") }),
      "VALIDATION",
      /archived; unarchive it first/,
    );
    expectCode(
      () => s.tasks.update(loose.id, { epicId: epic.id }, "user"),
      "VALIDATION",
      /archived; unarchive it first/,
    );
    expect(s.tasks.summary(loose.id).parent).toBeNull();
  });

  it("republishes its tasks when an epic is renamed, so their cards show the new title", () => {
    const { s, events, epic, child } = setup();
    const a = child("A");
    events.length = 0;
    s.tasks.update(epic.id, { title: "Storefront Revamp v2" }, "user");
    const upserted = events.flatMap((e) => (e.type === "task.upserted" ? [e.task] : []));
    expect(upserted.find((t) => t.id === a.id)?.parent?.title).toBe("Storefront Revamp v2");
  });

  it("creates an epic with its tasks all or nothing", () => {
    const { s, project, other } = setup();
    const a = s.tasks.create({ projectId: project.id, title: "A", plan: plan("a") });
    const b = s.tasks.create({ projectId: other.id, title: "B", plan: plan("a") });
    expectCode(() => s.tasks.createEpic({ projectId: project.id, title: "Half" }, [a.id, b.id], "user"), "VALIDATION");
    expect(s.tasks.summaries().some((t) => t.title === "Half")).toBe(false);
    expect(s.tasks.summary(a.id).parent).toBeNull();
    const made = s.tasks.createEpic({ projectId: project.id, title: "Whole" }, [a.id], "user");
    expect(made.children.map((c) => c.id)).toEqual([a.id]);
  });

  it("publishes the epic's card when a child changes", () => {
    const { s, events, epic, child } = setup();
    const a = child("A");
    events.length = 0;
    s.tasks.move(a.id, { status: "in_progress" }, "agent");
    const upserted = events.flatMap((e) => (e.type === "task.upserted" ? [e.task.id] : []));
    expect(upserted).toEqual(expect.arrayContaining([a.id, epic.id]));
    events.length = 0;
    s.plans.addSteps(s.tasks.detail(a.id).phases[0]!.id, [{ title: "more" }], "agent");
    expect(events).toContainEqual({ type: "task.detail_changed", taskId: epic.id });
  });
});

describe("closing an epic", () => {
  const closedEvent = (s: ReturnType<typeof setup>["s"], id: string) =>
    s.tasks.detail(id).events.find((e) => e.type === "closed");

  it("closes an epic as won't do with its open tasks, leaving its done tasks alone", () => {
    const { s, epic, child } = setup();
    const [a, b, c] = [child("A"), child("B"), child("C")];
    s.tasks.move(a.id, { status: "in_progress" }, "agent");
    s.tasks.move(b.id, { status: "done" }, "agent");
    s.tasks.close(epic.id, { resolution: "wont_do" }, "user");

    expect(s.tasks.summary(epic.id)).toMatchObject({ status: "done", resolution: "wont_do" });
    expect(s.tasks.summary(a.id)).toMatchObject({ status: "done", resolution: "wont_do" });
    expect(s.tasks.summary(b.id)).toMatchObject({ status: "done", resolution: null });
    expect(s.tasks.summary(c.id)).toMatchObject({ status: "done", resolution: "wont_do" });
    expect(closedEvent(s, a.id)?.payload).toMatchObject({ resolution: "wont_do", withEpic: epic.number });
    expect(closedEvent(s, b.id)).toBeUndefined();
    expect(closedEvent(s, epic.id)?.payload).toMatchObject({ resolution: "wont_do", from: "planned" });
    // Its tasks closing don't move it first: the close is the one entry.
    const moved = s.tasks.detail(epic.id).events.filter((e) => e.type === "status_changed" && e.payload.to === "done");
    expect(moved).toEqual([]);
  });

  it("closes an epic as done by or a duplicate of another task, its open tasks as won't do", () => {
    const { s, project, epic, child } = setup();
    const a = child("A");
    const other = s.tasks.create({ projectId: project.id, title: "Elsewhere", plan: plan("a") });
    s.tasks.close(epic.id, { resolution: "duplicate", byTaskId: other.id }, "user");
    expect(s.tasks.summary(epic.id)).toMatchObject({ resolution: "duplicate", resolvedBy: { id: other.id } });
    expect(s.tasks.summary(a.id)).toMatchObject({ resolution: "wont_do", resolvedBy: null });
    expect(closedEvent(s, epic.id)?.payload).toMatchObject({ byTask: other.number });

    const second = s.tasks.create({ projectId: project.id, title: "Second", kind: "epic" });
    s.tasks.close(second.id, { resolution: "completed", byTaskId: other.id }, "user");
    expect(s.tasks.summary(second.id)).toMatchObject({ status: "done", resolution: "completed" });
  });

  it("refuses to close an epic against itself or one of its own tasks", () => {
    expect.hasAssertions();
    const { s, epic, child } = setup();
    const a = child("A");
    expectCode(
      () => s.tasks.close(epic.id, { resolution: "duplicate", byTaskId: epic.id }, "user"),
      "VALIDATION",
      /itself/,
    );
    expectCode(
      () => s.tasks.close(epic.id, { resolution: "completed", byTaskId: a.id }, "user"),
      "VALIDATION",
      /own tasks/,
    );
    // Refused before anything changed.
    expect(s.tasks.summary(a.id).status).toBe("planned");
  });

  it("finishes an empty epic and one whose tasks are all archived", () => {
    const { s, project, epic, child } = setup();
    s.tasks.close(epic.id, { resolution: "wont_do" }, "user");
    expect(s.tasks.summary(epic.id).status).toBe("done");

    const other = s.tasks.create({ projectId: project.id, title: "Other", kind: "epic" });
    const a = s.tasks.create({ projectId: project.id, title: "A", epicId: other.id, plan: plan("a") });
    s.tasks.move(a.id, { status: "done" }, "agent");
    s.tasks.update(a.id, { archived: true }, "user");
    expect(s.tasks.summary(other.id).status).toBe("backlog");
    s.tasks.close(other.id, { resolution: "completed", byTaskId: epic.id }, "user");
    expect(s.tasks.summary(other.id).status).toBe("done");
    // Archiving another finished task doesn't move it back.
    const b = child("B");
    s.tasks.update(b.id, { epicId: other.id }, "user");
    expect(s.tasks.summary(other.id)).toMatchObject({ status: "planned", resolution: null });
  });

  it("closes an integration epic whose branch never merged, and says the branch was left", () => {
    const { s, epic, child } = setup();
    const branch = epicBranchName(s.tasks.summary(epic.id));
    s.tasks.setDelivery(epic.id, "integration", branch, "user");
    const a = child("A");
    s.tasks.move(a.id, { status: "done" }, "agent");
    expect(s.tasks.summary(epic.id).status).toBe("review");
    s.tasks.close(epic.id, { resolution: "wont_do" }, "user");
    expect(s.tasks.summary(epic.id)).toMatchObject({ status: "done", resolution: "wont_do" });
    expect(closedEvent(s, epic.id)?.payload).toMatchObject({ abandonedBranch: branch });
    // Closed, it no longer waits for the branch: no badge, no Mark merged, no merge hint for agents.
    expect(awaitingBranchMerge(s.tasks.summary(epic.id))).toBe(false);
    // A link change re-derives the epic, which stays closed.
    s.links.add(epic.id, { value: "https://github.com/acme/app/pull/9" }, "sail");
    expect(s.tasks.summary(epic.id).status).toBe("done");
  });

  it("clears the epic's attention request", () => {
    const { s, epic } = setup();
    s.attention.request(epic.id, "Which way?", "agent");
    s.tasks.close(epic.id, { resolution: "wont_do" }, "user");
    expect(s.tasks.summary(epic.id).attentionRequest).toBeNull();
  });

  it("reopens by itself when one of its tasks is reopened, added or unarchived, and logs why", () => {
    const { s, project, epic, child } = setup();
    const a = child("A");
    s.tasks.close(epic.id, { resolution: "wont_do" }, "user");
    s.tasks.move(a.id, { status: "in_progress" }, "user");
    expect(s.tasks.summary(epic.id)).toMatchObject({ status: "in_progress", resolution: null });
    const reopened = s.tasks
      .detail(epic.id)
      .events.find((e) => e.type === "status_changed" && e.payload.clearedResolution);
    expect(reopened?.payload).toMatchObject({
      from: "done",
      to: "in_progress",
      clearedResolution: "wont_do",
      fromChildren: true,
    });

    s.tasks.close(epic.id, { resolution: "wont_do" }, "user");
    s.tasks.create({ projectId: project.id, title: "New", epicId: epic.id, plan: plan("a") });
    expect(s.tasks.summary(epic.id)).toMatchObject({ status: "planned", resolution: null });
  });

  it("stays closed while its tasks change but none is open", () => {
    const { s, epic, child } = setup();
    const [a, b] = [child("A"), child("B")];
    s.tasks.close(epic.id, { resolution: "wont_do" }, "user");
    s.tasks.update(a.id, { archived: true }, "user");
    s.tasks.update(b.id, { epicId: null }, "user");
    expect(s.tasks.summary(epic.id)).toMatchObject({ status: "done", resolution: "wont_do" });
  });

  it("reopens on a move out of Done, deriving its status from its tasks", () => {
    const { s, epic, child } = setup();
    const [a, b] = [child("A"), child("B")];
    s.tasks.move(a.id, { status: "done" }, "agent");
    s.tasks.close(epic.id, { resolution: "wont_do" }, "user");
    // Back to work on the task closed with it.
    s.tasks.move(epic.id, { status: "planned" }, "user");
    expect(s.tasks.summary(epic.id)).toMatchObject({ status: "done", resolution: null });
    const last = s.tasks.detail(epic.id).events.findLast((e) => e.type === "status_changed");
    expect(last?.payload).toMatchObject({ from: "done", to: "done", clearedResolution: "wont_do" });
    expect(last?.payload.fromChildren).toBeUndefined();
    expect(s.tasks.summary(b.id).resolution).toBe("wont_do");

    s.tasks.close(epic.id, { resolution: "wont_do" }, "user");
    s.tasks.archiveFinishedEpic(epic.id, "user");
    expectCode(() => s.tasks.move(epic.id, { status: "planned" }, "user"), "VALIDATION", /unarchive it first/);

    const empty = setup();
    empty.s.tasks.close(empty.epic.id, { resolution: "wont_do" }, "user");
    empty.s.tasks.move(empty.epic.id, { status: "in_progress" }, "user");
    expect(empty.s.tasks.summary(empty.epic.id)).toMatchObject({ status: "backlog", resolution: null });
  });
});

describe("integration epics", () => {
  const snapshot = (state: "open" | "draft" | "merged", headRef: string | null) => ({
    state,
    title: "Epic",
    checks: "passing" as const,
    reviewDecision: null,
    mergeable: "mergeable" as const,
    headRef,
    updatedAt: null,
  });

  /** An epic delivered through its branch, with its tasks done. */
  function finished() {
    const ctx = setup();
    const branch = epicBranchName(ctx.s.tasks.summary(ctx.epic.id));
    ctx.s.tasks.setDelivery(ctx.epic.id, "integration", branch, "user");
    const [a, b] = [ctx.child("A"), ctx.child("B")];
    ctx.s.tasks.move(a.id, { status: "done" }, "agent");
    ctx.s.tasks.move(b.id, { status: "done" }, "agent");
    const pr = ctx.s.links.add(ctx.epic.id, { value: "https://github.com/acme/app/pull/9" }, "sail");
    return { ...ctx, branch, a, b, pr };
  }

  it("stays in Review until a PR from its branch merges, ignoring an open one and a merged one from another branch", () => {
    const { s, epic, branch, pr } = finished();
    expect(s.tasks.summary(epic.id)).toMatchObject({ status: "review", integrationMerge: { merged: false } });
    s.links.setSnapshot(pr.id, snapshot("draft", branch));
    expect(s.tasks.summary(epic.id)).toMatchObject({
      status: "review",
      integrationMerge: { merged: false, pr: { number: 9 } },
    });
    s.links.setSnapshot(pr.id, snapshot("merged", "feature/other"));
    expect(s.tasks.summary(epic.id).status).toBe("review");
  });

  it("is Done once its PR from the branch merges, and logs which", () => {
    const { s, epic, branch, pr } = finished();
    s.links.setSnapshot(pr.id, snapshot("merged", branch));
    expect(s.tasks.summary(epic.id)).toMatchObject({
      status: "done",
      integrationMerge: { merged: true, by: "pr" },
    });
    const change = s.tasks.detail(epic.id).events.find((e) => e.type === "status_changed" && e.payload.to === "done");
    expect(change?.payload).toMatchObject({ fromChildren: true, mergedPr: "acme/app#9" });
  });

  it("goes back to Review when its merged PR is unlinked, and Done again when a task finishes after the merge", () => {
    const { s, epic, branch, pr, a } = finished();
    s.links.setSnapshot(pr.id, snapshot("merged", branch));
    s.links.remove(pr.id, "user");
    expect(s.tasks.summary(epic.id).status).toBe("review");
    const again = s.links.add(epic.id, { value: "https://github.com/acme/app/pull/9" }, "user");
    s.links.setSnapshot(again.id, snapshot("merged", branch));
    expect(s.tasks.summary(epic.id).status).toBe("done");
    // A reopened task pulls the epic back; the merge stays on record, so finishing it again finishes the epic.
    s.tasks.move(a.id, { status: "in_progress" }, "agent");
    expect(s.tasks.summary(epic.id).status).toBe("in_progress");
    s.tasks.move(a.id, { status: "done" }, "agent");
    expect(s.tasks.summary(epic.id).status).toBe("done");
  });

  it("is Done once its project has its repository back, when its release merged while it had none", () => {
    const repository = "github.com/acme/app";
    const folder = "/code/app";
    for (const filled of [false, true]) {
      // A machine's own server is the one that reads a folder's address by itself.
      const { services: s } = createTestHarness(filled ? { role: "runner" } : {});
      const project = s.projects.create({ title: "App", repository, ...(filled ? { workspaceRoot: folder } : {}) });
      const epic = s.tasks.create({ projectId: project.id, title: "Checkout", kind: "epic" });
      asOwner(() => s.tasks.setDelivery(epic.id, "integration", "develop", "user", { adopted: true, byUser: true }));
      const task = s.tasks.create({ projectId: project.id, title: "A", epicId: epic.id, plan: plan("a") });
      const merged = (taskId: string, n: number, headRef: string, baseRef: string) => {
        const link = s.links.add(taskId, { value: `https://${repository}/pull/${n}` }, "user");
        const mergedAt = `2026-10-01T10:0${n}:00.000Z`;
        s.links.setSnapshot(link.id, { ...snapshot("merged", headRef), baseRef, defaultBranch: "main", mergedAt });
      };
      merged(task.id, 1, "feat/a", "develop");
      s.tasks.move(task.id, { status: "done" }, "user");
      s.projects.update(project.id, { repository: null });
      merged(epic.id, 2, "develop", "main");
      expect(s.tasks.summary(epic.id)).toMatchObject({ status: "review", integrationMerge: { merged: false } });
      if (filled) s.projects.fillRepository(project.id, folder, repository);
      else s.projects.update(project.id, { repository });
      expect(s.tasks.summary(epic.id)).toMatchObject({ status: "done", integrationMerge: { merged: true } });
    }
  });

  it("is Done when marked merged by moving it to Done", () => {
    const { s, epic } = finished();
    s.tasks.move(epic.id, { status: "done" }, "user");
    const done = s.tasks.summary(epic.id);
    expect(done).toMatchObject({ status: "done", integrationMerge: { merged: true, by: "manual" } });
    const detail = s.tasks.detail(epic.id);
    expect(detail.events.map((e) => e.type)).toContain("integration_marked_merged");
    expect(detail.events.find((e) => e.type === "status_changed" && e.payload.to === "done")?.payload).toMatchObject({
      markedMerged: true,
    });
  });

  it("refuses to mark it merged while tasks are open, with no tasks, or when it doesn't deliver through a branch", () => {
    expect.hasAssertions();
    const { s, epic, a, project } = finished();
    s.tasks.move(a.id, { status: "review" }, "agent");
    expectCode(() => s.tasks.move(epic.id, { status: "done" }, "user"), "VALIDATION", /still open: #\d+/);
    const empty = s.tasks.create({ projectId: project.id, title: "Empty", kind: "epic" });
    s.tasks.setDelivery(empty.id, "integration", "epic/9-empty", "user");
    expectCode(() => s.tasks.move(empty.id, { status: "done" }, "user"), "VALIDATION", /none yet/);
    const plain = s.tasks.create({ projectId: project.id, title: "Plain", kind: "epic" });
    expectCode(() => s.tasks.move(plain.id, { status: "done" }, "user"), "VALIDATION", /follows its child/);
    s.tasks.setDelivery(plain.id, "main", null, "user");
    expectCode(() => s.tasks.move(plain.id, { status: "done" }, "user"), "VALIDATION", /follows its child/);
  });

  it("finishes on its tasks alone without integration delivery, and waits for a merge once it switches to integration", () => {
    const { s, project } = setup();
    const epic = s.tasks.create({ projectId: project.id, title: "Main", kind: "epic" });
    const task = s.tasks.create({ projectId: project.id, title: "T", epicId: epic.id, plan: plan("a") });
    // No delivery chosen, then main: done on its tasks alone either way.
    s.tasks.move(task.id, { status: "done" }, "agent");
    expect(s.tasks.summary(epic.id)).toMatchObject({ status: "done", integrationMerge: null });
    s.tasks.setDelivery(epic.id, "main", null, "user");
    expect(s.tasks.summary(epic.id)).toMatchObject({ status: "done", integrationMerge: null });
    s.tasks.setDelivery(epic.id, "integration", "epic/5-main", "user", { byUser: true });
    expect(s.tasks.summary(epic.id).status).toBe("review");
  });

  it("forgets a merge marked by hand once a task is open again, so later work waits for a merge too", () => {
    const { s, epic, a, project } = finished();
    s.tasks.move(epic.id, { status: "done" }, "user");
    s.tasks.move(a.id, { status: "in_progress" }, "agent");
    expect(s.tasks.summary(epic.id).status).toBe("in_progress");
    s.tasks.move(a.id, { status: "done" }, "agent");
    expect(s.tasks.summary(epic.id)).toMatchObject({ status: "review", integrationMerge: { merged: false } });
    // A task added after the mark counts the same.
    s.tasks.move(epic.id, { status: "done" }, "user");
    const late = s.tasks.create({ projectId: project.id, title: "Late", epicId: epic.id, plan: plan("a") });
    expect(s.tasks.summary(epic.id).status).toBe("planned");
    s.tasks.move(late.id, { status: "done" }, "agent");
    expect(s.tasks.summary(epic.id).status).toBe("review");
  });

  it("clears a merge marked by hand when the delivery changes, and re-derives the epic", () => {
    const { s, epic, a, b, branch } = finished();
    s.tasks.move(epic.id, { status: "done" }, "user");
    // Same branch again is a no-op, so the mark stays.
    s.tasks.setDelivery(epic.id, "integration", branch, "user");
    expect(s.tasks.summary(epic.id).status).toBe("done");
    // Its tasks' work is on this branch, so the epic can't leave it.
    expect(() => s.tasks.setDelivery(epic.id, "integration", "epic/99-elsewhere", "user")).toThrow(/already started/);
    expect(s.tasks.summary(epic.id).status).toBe("done");
    // Closed without any work on the branch, nothing holds it there.
    for (const task of [a, b]) {
      s.tasks.move(task.id, { status: "planned" }, "user");
      s.tasks.close(task.id, { resolution: "wont_do" }, "user");
    }
    s.tasks.move(epic.id, { status: "done" }, "user");
    s.tasks.setDelivery(epic.id, "integration", "epic/99-elsewhere", "user");
    expect(s.tasks.summary(epic.id)).toMatchObject({ status: "review", integrationMerge: { merged: false } });
  });
});
