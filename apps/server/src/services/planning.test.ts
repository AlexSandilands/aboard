import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestHarness } from "../test/harness.ts";
import { signInBrowser } from "../test/signIn.ts";
import { planSkillFor, tasksToPlan } from "./planning.ts";

type Harness = ReturnType<typeof createTestHarness>;

const plan = { phases: [{ title: "Build", steps: [{ title: "Do it" }] }] };
const LAUNCH = {
  prompt: "Plan them",
  modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5", options: [] },
  runtimeMode: "full-access",
  workspace: { mode: "current" },
} as const;

describe("bulk planning", () => {
  let h: Harness;
  let projectId: string;

  beforeEach(() => {
    h = createTestHarness();
    projectId = h.services.projects.create({ title: "Alpha" }).id;
  });
  afterEach(() => h.db.close());

  const task = (title: string, extra: Record<string, unknown> = {}) =>
    h.services.tasks.create({ projectId, title, ...extra });

  it("takes Backlog and plan-less tasks of the project, in order and once each", () => {
    const a = task("A");
    const b = task("B");
    // In Backlog with a plan already: it can still be re-planned before it starts.
    h.services.plans.setPlan(b.id, plan, "user");
    const tasks = tasksToPlan(h.services, projectId, [`#${b.number}`, a.id, b.id]);
    expect(tasks.map((t) => t.id)).toEqual([b.id, a.id]);
  });

  it("refuses planned tasks, epics, archived, done and other projects' tasks, naming each", () => {
    const planned = task("Planned", { plan });
    h.services.tasks.move(planned.id, { status: "planned" }, "user");
    const epic = task("Epic", { kind: "epic" });
    const archived = task("Old");
    h.services.tasks.update(archived.id, { archived: true }, "user");
    const foreign = h.services.tasks.create({
      projectId: h.services.projects.create({ title: "Beta" }).id,
      title: "F",
    });
    const refs = [planned.id, epic.id, archived.id, foreign.id];
    expect(() => tasksToPlan(h.services, projectId, refs)).toThrow(
      `#${planned.number} already has a plan; #${epic.number} is an epic: plan its tasks instead; #${archived.number} is archived; #${foreign.number} is in another project`,
    );
  });

  it("follows the project's skill, else the board's", () => {
    expect(planSkillFor(h.services, projectId)).toEqual({ source: "builtin" });
    const global = { source: "global", name: "plan-loop", path: "/home/me/.claude/skills/plan-loop/SKILL.md" } as const;
    h.services.settings.update({ planSkill: global });
    expect(planSkillFor(h.services, projectId)).toEqual(global);
    const local = { source: "project", name: "ours", path: "/work/.claude/skills/ours/SKILL.md" } as const;
    h.services.projects.update(projectId, { planSkill: local });
    expect(planSkillFor(h.services, projectId)).toEqual(local);
    expect(h.services.settings.get().planSkill).toEqual(global);
  });

  // Planning the tasks together starts a session on a machine (plan-session, integrations/sessionLaunch.test.ts):
  // Cortex has no T3 Code of its own to start a thread in.
  it("starts no T3 thread on Cortex, and links nothing", async () => {
    const a = task("A");
    let started = 0;
    h.integrations.startT3ProjectThread = () => {
      started++;
      return Promise.resolve({ environmentId: "env-1", threadId: "th" });
    };
    const { request } = await signInBrowser(h);
    const res = await request(`/api/projects/${projectId}/plan-thread`, {
      method: "POST",
      json: { ...LAUNCH, taskIds: [a.id] },
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("NEEDS_RUNNER");
    expect(started).toBe(0);
    expect(h.services.tasks.summary(a.id).links).toEqual([]);
  });
});
