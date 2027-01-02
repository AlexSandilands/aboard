import { type PlanInput } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppError } from "../errors.ts";
import { createTestHarness } from "../test/harness.ts";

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

describe("epics", () => {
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

  it("brings an archived task back when it is moved out of Done, and its archived epic with it", () => {
    const { s, epic, child } = setup();
    const a = child("A");
    const b = child("B");
    for (const t of [a, b]) s.tasks.move(t.id, { status: "done" }, "user");
    s.tasks.update(epic.id, { archived: true }, "user");
    const moved = s.tasks.move(a.id, { status: "planned" }, "agent");
    expect(moved).toMatchObject({ status: "planned", archivedAt: null });
    expect(s.tasks.detail(a.id).events.slice(-2)).toMatchObject([
      { type: "status_changed", payload: { from: "done", to: "planned" } },
      { type: "unarchived", actor: "agent" },
    ]);
    expect(s.tasks.summary(epic.id)).toMatchObject({ archivedAt: null, status: "planned" });
    expect(s.tasks.summary(b.id).archivedAt).not.toBeNull();

    // Out of any other column it stays archived.
    s.tasks.update(a.id, { archived: true }, "user");
    expect(s.tasks.move(a.id, { status: "backlog" }, "agent").archivedAt).not.toBeNull();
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
});
