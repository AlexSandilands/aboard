import type { PlanInput } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { AppError } from "../errors.ts";
import { createTestHarness } from "../test/harness.ts";

const plan: PlanInput = { phases: [{ title: "Build", steps: [{ title: "a" }] }] };

function setup() {
  const h = createTestHarness();
  const s = h.services;
  const project = s.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
  const other = s.projects.create({ title: "Beta", repository: "github.com/acme/beta" });
  const task = (title: string, projectId = project.id) => s.tasks.create({ projectId, title, plan });
  return { ...h, s, project, other, task };
}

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

describe("task relations", () => {
  it("is blocked until every blocker is Done, whatever its resolution", () => {
    const { s, task } = setup();
    const a1 = task("A1");
    const a2 = task("A2");
    const b = task("B");
    s.tasks.update(b.id, { addBlockedBy: [a1.id, a2.id] }, "agent");
    s.tasks.move(a1.id, { status: "done" }, "agent");
    expect(s.tasks.summary(b.id).blocked).toBe(true);
    s.tasks.close(a2.id, { resolution: "wont_do" }, "user");
    expect(s.tasks.summary(b.id).blocked).toBe(false);
    s.tasks.move(a2.id, { status: "in_progress" }, "user");
    expect(s.tasks.summary(b.id).blocked).toBe(true);
  });

  it("keeps an archived, unfinished blocker blocking, and marks it archived", () => {
    const { s, task } = setup();
    const a = task("A");
    const b = task("B");
    s.tasks.update(b.id, { addBlockedBy: [a.id] }, "agent");
    s.tasks.update(a.id, { archived: true }, "user");
    const after = s.tasks.summary(b.id);
    expect(after.blocked).toBe(true);
    expect(after.blockedBy[0]).toMatchObject({ id: a.id, archived: true });
  });

  it("rejects a cycle and spells out the chain", () => {
    const { s, task } = setup();
    const a = task("A");
    const b = task("B");
    const c = task("C");
    s.tasks.update(b.id, { addBlockedBy: [a.id] }, "agent");
    s.tasks.update(c.id, { addBlockedBy: [b.id] }, "agent");
    // A blocks B blocks C, so C can't block A.
    expectCode(
      () => s.tasks.update(a.id, { addBlockedBy: [c.id] }, "agent"),
      "VALIDATION",
      new RegExp(
        `#${c.number} cannot block #${a.number}.*#${a.number} blocks #${b.number} blocks #${c.number} blocks #${a.number}`,
      ),
    );
    expectCode(() => s.tasks.update(b.id, { addBlockedBy: [a.id, b.id] }, "agent"), "VALIDATION", /itself/);
    expect(s.tasks.summary(a.id).blockedBy).toEqual([]);
  });

  it("is all or nothing when one blocker in a call is refused", () => {
    const { s, task } = setup();
    const a = task("A");
    const b = task("B");
    const c = task("C");
    s.tasks.update(b.id, { addBlockedBy: [a.id] }, "agent");
    expectCode(() => s.tasks.update(a.id, { addBlockedBy: [c.id, b.id] }, "agent"), "VALIDATION", /cycle/);
    expect(s.tasks.summary(a.id).blockedBy).toEqual([]);
  });
});
