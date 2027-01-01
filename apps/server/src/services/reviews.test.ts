import type { PlanInput } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createRepos } from "../db/repos/index.ts";
import { AppError } from "../errors.ts";
import { createTestHarness } from "../test/harness.ts";
import { asOwner } from "../test/signIn.ts";

const plan: PlanInput = { phases: [{ title: "Build", steps: [{ title: "a" }] }] };

/** On Cortex a task is reviewed on the machine that holds it (ADR 0042): `held` puts it on one. */
function setup({ held = true } = {}) {
  const h = createTestHarness();
  const s = h.services;
  const project = s.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
  const task = s.tasks.create({ projectId: project.id, title: "Feature", plan });
  if (held) {
    const machine = s.fleet.add({
      instanceId: "engine-1",
      name: "engine",
      routes: [{ kind: "socket", deviceId: "d" }],
    });
    createRepos(h.db).holds.insert({ taskId: task.id, machineId: machine.id, heldAt: new Date().toISOString() });
  }
  return { ...h, s, project, task };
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

describe("reviews", () => {
  it("opens no round, and reviews nothing by itself, while no machine holds the task", () => {
    const { s, task } = setup({ held: false });
    s.settings.update({ autoReview: true });
    expect(s.reviews.effectiveAutoReview(task.id)).toBe(false);
    expectCode(() => s.reviews.openRound(task.id, { trigger: "manual", actor: "agent" }), "NEEDS_RUNNER");
    expect(s.tasks.move(task.id, { status: "review" }, "agent").status).toBe("review");
    expect(s.reviews.list(task.id)).toEqual([]);
  });

  describe("the board opens the next round", () => {
    const gating = {
      findings: [
        { severity: "blocking" as const, title: "A" },
        { severity: "major" as const, title: "B" },
        { severity: "minor" as const, title: "C" },
      ],
    };

    it("when the last blocking or major finding is resolved, fixed or declined", () => {
      const { s, task } = setup();
      s.settings.update({ autoReview: true });
      s.tasks.move(task.id, { status: "review" }, "agent");
      s.reviews.submit(task.id, gating, "reviewer");
      s.reviews.resolveFinding(task.id, "R1.1", { status: "fixed" }, "agent");
      // One gating finding is still open, and a minor one doesn't count.
      expect(s.reviews.list(task.id)).toHaveLength(1);
      s.reviews.resolveFinding(task.id, "R1.2", { status: "wont_fix", note: "By design" }, "agent");
      const rounds = s.reviews.list(task.id);
      expect(rounds).toHaveLength(2);
      expect(rounds[1]).toMatchObject({ round: 2, status: "pending", trigger: "manual", openedBy: "board" });
      expect(s.tasks.summary(task.id).review?.state).toBe("pending");
      expect(s.tasks.detail(task.id).events.map((e) => e.type)).toContain("review_opened");
    });

    it("not at the round limit, not on reopening, not after a clean round, and not with auto-review off", () => {
      const { s, task } = setup();
      s.settings.update({ autoReview: true, reviewMaxRounds: 1 });
      s.tasks.move(task.id, { status: "review" }, "agent");
      s.reviews.submit(task.id, { findings: [{ severity: "major", title: "A" }] }, "reviewer");
      s.reviews.resolveFinding(task.id, "R1.1", { status: "fixed" }, "agent");
      expect(s.reviews.list(task.id)).toHaveLength(1);

      s.settings.update({ reviewMaxRounds: 3 });
      s.reviews.resolveFinding(task.id, "R1.1", { status: "open" }, "agent");
      expect(s.reviews.list(task.id)).toHaveLength(1);

      s.settings.update({ autoReview: false });
      s.reviews.resolveFinding(task.id, "R1.1", { status: "fixed" }, "agent");
      expect(s.reviews.list(task.id)).toHaveLength(1);
      // A task override turns it back on for this task alone.
      s.tasks.update(task.id, { autoReview: true }, "user");
      s.reviews.resolveFinding(task.id, "R1.1", { status: "fixed", note: "again" }, "agent");
      expect(s.reviews.list(task.id)).toHaveLength(2);

      s.reviews.submit(task.id, { findings: [{ severity: "minor", title: "B" }] }, "reviewer");
      s.reviews.resolveFinding(task.id, "R2.1", { status: "fixed" }, "agent");
      expect(s.reviews.list(task.id)).toHaveLength(2);
    });
  });

  it("refuses a second submission to a named round, and opens the next round for one that names none", () => {
    const { s, task } = setup();
    s.reviews.submit(task.id, { findings: [] }, "reviewer");
    expect(s.tasks.summary(task.id).review?.state).toBe("clean");
    expectCode(() => s.reviews.submit(task.id, { round: 1, findings: [] }, "reviewer"), "CONFLICT");
    const second = s.reviews.submit(task.id, { findings: [{ severity: "minor", title: "x" }] }, "reviewer");
    expect(second.round).toBe(2);
  });

  it("only changes a round's status from the one the caller expects", () => {
    const { s, task } = setup();
    const opened = s.reviews.openRound(task.id, { trigger: "manual", actor: "agent" });
    s.reviews.submit(task.id, { findings: [] }, "reviewer");
    expect(s.reviews.setRoundStatus(opened.id, "stalled", { actor: "board", from: ["pending"] })).toBeNull();
    expect(s.reviews.markNudged(opened.id, "board")).toBe(false);
    expect(s.reviews.list(task.id)[0]).toMatchObject({ status: "submitted", nudgedAt: null });
  });
});

describe("a round issued for another target branch", () => {
  const retarget = (t: ReturnType<typeof setup>, targetBranch: string) =>
    asOwner(() => t.s.tasks.update(t.task.id, { targetBranch }, "user", { byUser: true }));
  const open = (t: ReturnType<typeof setup>) => t.s.reviews.openRound(t.task.id, { trigger: "manual", actor: "agent" });

  it("is replaced by a new one, and takes no review any more", () => {
    const t = setup();
    retarget(t, "develop");
    const first = open(t);
    expect(open(t).id).toBe(first.id);
    retarget(t, "release/4");
    // Nothing changes on the round its reviewer is reading for.
    expect(t.s.reviews.list(t.task.id)).toMatchObject([{ status: "pending", targetBranch: "develop" }]);
    const second = open(t);
    expect(second).toMatchObject({ round: 2, status: "pending", targetBranch: "release/4" });
    expect(second.id).not.toBe(first.id);
    expect(t.s.reviews.list(t.task.id)[0]).toMatchObject({ status: "failed", targetBranch: "develop" });
    expect(t.s.tasks.summary(t.task.id).review).toMatchObject({ round: 1, state: "pending" });
    expect(() => t.s.reviews.submit(t.task.id, { round: 1, findings: [] }, "first")).toThrow(/replaced by round 2/);
    // One that doesn't say which round it read for may be the first reviewer.
    expect(() => t.s.reviews.submit(t.task.id, { findings: [] }, "first")).toThrow(/pass round: 2/);
    t.s.reviews.submit(t.task.id, { round: 2, findings: [] }, "second");
    expect(t.s.tasks.summary(t.task.id).review).toMatchObject({ round: 1, state: "clean" });
    expect(t.s.reviews.submit(t.task.id, { findings: [] }, "third")).toMatchObject({ round: 3 });
  });

  it("keeps its branch when a review of it is submitted after the change", () => {
    const t = setup();
    retarget(t, "develop");
    open(t);
    retarget(t, "release/4");
    expect(t.s.reviews.submit(t.task.id, { round: 1, findings: [] }, "first")).toMatchObject({
      targetBranch: "develop",
    });
  });

  it("isn't the board's own reviewer's to claim", () => {
    const t = setup();
    const round = open(t);
    retarget(t, "develop");
    const claim = (id: string) => t.s.reviews.setRoundStatus(id, "running", { actor: "board", from: ["pending"] });
    expect(claim(round.id)).toBeNull();
    expect(claim(open(t).id)).toMatchObject({ status: "running", targetBranch: "develop" });
  });
});
