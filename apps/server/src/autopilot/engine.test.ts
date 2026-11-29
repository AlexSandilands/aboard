import { autopilotRunEventText, clockTime, rateLimitMessage, type AutopilotRun, type PlanInput } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AppError } from "../errors.ts";
import { createTestHarness } from "../test/harness.ts";
import { createAutopilotEngine, RATE_LIMIT_FALLBACK_MS, type AutopilotEngine } from "./engine.ts";
import {
  defineAutomation,
  type Candidate,
  type CheckContext,
  type Runner,
  type RunnerResult,
  type RunPatch,
} from "./types.ts";

const plan: PlanInput = { phases: [{ title: "Do", steps: [{ title: "it" }] }] };

/** One candidate per Planned task (not an epic, which rolls up from its tasks) in the projects where the automation is on. */
const plannedCandidates = (key: string, { services, projects }: CheckContext<unknown>): Candidate[] =>
  projects.flatMap(({ project }) =>
    services.tasks
      .summaries({ projectId: project.id, status: "planned" })
      .filter((t) => t.kind !== "epic")
      .map((t) => ({ dedupeKey: `${key}:${t.id}`, summary: `touch #${t.number}`, taskId: t.id })),
  );

interface Deferred {
  run: AutopilotRun;
  resolve(patch: RunPatch): void;
  reject(error: Error): void;
  /** What the engine gave the runner to record details while the run goes. */
  update: (patch: RunPatch) => void;
}

function setup(opts: { now?: () => Date; runEnded?: (run: AutopilotRun) => void } = {}) {
  let checks = 0;
  const noop = defineAutomation({
    key: "noop",
    title: "No-op",
    description: "Labels Planned tasks.",
    needsAgent: false,
    schema: z.object({ label: z.string() }),
    fields: [{ key: "label", label: "Label", kind: "text" }],
    defaults: { label: "touched" },
    check: (ctx) => {
      checks += 1;
      return plannedCandidates("noop", ctx);
    },
    act: (candidate, ctx) => {
      ctx.services.tasks.update(candidate.taskId!, { labels: [ctx.config.label] }, ctx.actor);
      return {};
    },
  });
  const agent = defineAutomation({
    key: "agent",
    title: "Agent",
    description: "Starts an agent on Planned tasks.",
    needsAgent: true,
    schema: z.object({}),
    fields: [],
    defaults: {},
    check: (ctx) => plannedCandidates("agent", ctx),
    act: async (_candidate, ctx) => {
      // What the runner recorded is the run's already; the action's own result is just how it went.
      const {
        result: _result,
        output: _output,
        ...patch
      } = await ctx.runner.start({
        run: ctx.run,
        prompt: "go",
        operation: "taskRun",
        options: ctx.config,
      });
      return patch;
    },
  });
  // Ignores its scopes and claims every Planned task is board-wide.
  const stray = defineAutomation({
    key: "stray",
    title: "Stray",
    description: "Returns more than it was asked for.",
    needsAgent: false,
    schema: z.object({}),
    fields: [],
    defaults: {},
    check: ({ services }) =>
      services.tasks
        .summaries({ status: "planned" })
        .map((t) => ({ dedupeKey: `stray:${t.id}`, summary: "stray", taskId: t.id, projectId: null })),
    act: () => ({}),
  });
  // Like Recurring tasks: one candidate per project, with no task.
  const projectWide = defineAutomation({
    key: "project_wide",
    title: "Project-wide",
    description: "Acts once per project.",
    needsAgent: false,
    schema: z.object({}),
    fields: [],
    defaults: {},
    check: ({ projects }) =>
      projects.map(({ project }) => ({
        dedupeKey: `project_wide:${project.id}`,
        summary: "act",
        projectId: project.id,
      })),
    act: () => ({}),
  });
  const started: Deferred[] = [];
  const runner: Runner = {
    start: ({ run }, update = () => {}) =>
      new Promise<RunnerResult>((resolve, reject) => {
        started.push({ run, resolve: (patch) => resolve({ ...patch, result: null }), reject, update });
      }),
  };
  const h = createTestHarness({ integrations: { automations: [noop, agent, stray, projectWide] } });
  const engine = createAutopilotEngine({
    services: () => h.services,
    bus: h.bus,
    runner,
    debounceMs: 5,
    tickMs: 1_000_000,
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.runEnded ? { runEnded: opts.runEnded } : {}),
    log: { warn: () => {} },
  });
  engines.push(engine);
  const s = h.services;
  const project = s.projects.create({ title: "Alpha", workspaceRoot: "/work/alpha" });
  const other = s.projects.create({ title: "Beta", workspaceRoot: "/work/beta" });
  const task = s.tasks.create({ projectId: project.id, title: "One", plan });
  const runs = (automation?: string) =>
    [...s.autopilot.runsForProject(project.id), ...s.autopilot.runsForProject(other.id)].filter(
      (r) => !automation || r.automation === automation,
    );
  return { ...h, s, engine, project, other, task, started, runs, checks: () => checks };
}

const engines: AutopilotEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.stop();
});

const settle = async (engine: AutopilotEngine) => {
  await engine.pass();
  await engine.idle();
};

describe("scopes", () => {
  it("runs nothing while every automation is off, which is the default", async () => {
    const { engine, runs, checks } = setup();
    await settle(engine);
    expect(runs()).toEqual([]);
    // An automation that is on nowhere isn't even checked.
    expect(checks()).toBe(0);
  });

  it("runs where the board turns it on, unless a project turns it off", async () => {
    const { s, engine, project, other, runs } = setup();
    const b = s.tasks.create({ projectId: other.id, title: "Two", plan });
    s.autopilot.setScope("board", null, "noop", { mode: "on" });
    s.autopilot.setScope("project", other.id, "noop", { mode: "off" });
    await settle(engine);
    expect(runs("noop").map((r) => r.projectId)).toEqual([project.id]);

    s.autopilot.setScope("project", other.id, "noop", { mode: "inherit" });
    await settle(engine);
    expect(runs("noop").map((r) => r.taskId)).toContain(b.id);
  });

  it("runs in a project switched on while the board is off, with that project's config", async () => {
    const { s, engine, task, runs } = setup();
    s.autopilot.setScope("board", null, "noop", { mode: "off", config: { label: "board" } });
    s.autopilot.setScope("project", task.projectId, "noop", { mode: "on", config: { label: "mine" } });
    await settle(engine);
    expect(runs("noop")).toHaveLength(1);
    expect(s.tasks.summary(task.id).labels).toEqual(["mine"]);
  });
});

describe("auto-pause", () => {
  it("leaves out a project the automation paused itself in, until it is resumed", async () => {
    const { s, engine, project, other, runs } = setup();
    s.tasks.create({ projectId: other.id, title: "Two", plan });
    s.autopilot.setScope("board", null, "noop", { mode: "on" });
    for (const n of [1, 2, 3]) {
      const run = s.autopilot.record({
        automation: "noop",
        candidate: { dedupeKey: `failed:${n}`, summary: "x", projectId: project.id },
        dryRun: false,
      })!;
      s.autopilot.start(run.id);
      s.autopilot.finish(run.id, { status: "failed", error: "boom" });
    }
    expect(s.autopilot.isAutoPaused("noop", project.id)).toBe(true);
    await settle(engine);
    const acted = () => runs("noop").filter((r) => r.status === "succeeded");
    expect(acted().map((r) => r.projectId)).toEqual([other.id]);

    s.autopilot.resumeAutoPause("noop", project.id);
    await settle(engine);
    expect(acted().map((r) => r.projectId)).toContain(project.id);
  });
});

describe("epic scope", () => {
  /** An epic holding one Planned task, next to the setup's loose task. */
  function withEpic() {
    const t = setup();
    const child = t.s.tasks.create({ projectId: t.project.id, title: "In the epic", plan });
    const epic = t.s.tasks.createEpic({ projectId: t.project.id, title: "Epic" }, [child.id], "agent");
    const ran = () => t.runs("noop").flatMap((r) => (r.taskId ? [r.taskId] : []));
    return { ...t, child, epic, ran };
  }

  it("switches an automation on for the epic's tasks only, while the project and board are off", async () => {
    const { s, engine, epic, child, task, ran } = withEpic();
    s.autopilot.setScope("epic", epic.id, "noop", { mode: "on" }, epic.projectId);
    await settle(engine);
    expect(ran()).toEqual([child.id]);
    expect(ran()).not.toContain(task.id);
  });

  it("lets an epic switch an automation off for its tasks while the project is on", async () => {
    const { s, engine, epic, child, task, ran } = withEpic();
    s.autopilot.setScope("project", epic.projectId, "noop", { mode: "on" });
    s.autopilot.setScope("epic", epic.id, "noop", { mode: "off" }, epic.projectId);
    await settle(engine);
    expect(ran()).toContain(task.id);
    expect(ran()).not.toContain(child.id);
  });

  it("follows the project, then the board, while the epic is on Inherit", async () => {
    const { s, engine, epic, child, ran } = withEpic();
    s.autopilot.setScope("board", null, "noop", { mode: "on" });
    s.autopilot.setScope("epic", epic.id, "noop", { mode: "inherit" }, epic.projectId);
    await settle(engine);
    expect(ran()).toContain(child.id);
  });

  it("uses the epic's config over the project's for its tasks, and the project's for the rest", async () => {
    const { s, engine, epic, child, task } = withEpic();
    s.autopilot.setScope("project", epic.projectId, "noop", { mode: "on", config: { label: "project" } });
    s.autopilot.setScope("epic", epic.id, "noop", { config: { label: "epic" } }, epic.projectId);
    await settle(engine);
    expect(s.tasks.summary(child.id).labels).toEqual(["epic"]);
    expect(s.tasks.summary(task.id).labels).toEqual(["project"]);
  });

  it("stops counting an epic once it is archived, and counts it again when unarchived", () => {
    const { s, epic, child } = withEpic();
    const noop = s.autopilot.automations().find((a) => a.key === "noop")!;
    s.autopilot.setScope("project", epic.projectId, "noop", { mode: "on", config: { label: "project" } });
    s.autopilot.setScope("epic", epic.id, "noop", { mode: "off", config: { label: "epic" } }, epic.projectId);
    const resolve = () => s.autopilot.resolve(noop, epic.projectId, epic.id);
    expect(resolve()).toEqual({ enabled: false, preview: false, source: "epic", config: { label: "epic" } });

    // An epic can only be archived once its tasks are finished; the finished task then follows the project.
    s.tasks.move(child.id, { status: "done" }, "agent");
    s.tasks.update(epic.id, { archived: true }, "user");
    expect(resolve()).toEqual({ enabled: true, preview: false, source: "project", config: { label: "project" } });
    expect(s.autopilot.projectsWithEpicOn(noop).size).toBe(0);

    s.tasks.update(epic.id, { archived: false }, "user");
    expect(resolve()).toEqual({ enabled: false, preview: false, source: "epic", config: { label: "epic" } });
  });

  it("looks at a project for an epic that is on, but not for one that is off or archived", () => {
    const { s, epic, child } = withEpic();
    const noop = s.autopilot.automations().find((a) => a.key === "noop")!;
    s.autopilot.setScope("epic", epic.id, "noop", { mode: "off" }, epic.projectId);
    expect(s.autopilot.projectsWithEpicOn(noop).size).toBe(0);
    s.autopilot.setScope("epic", epic.id, "noop", { mode: "on" }, epic.projectId);
    expect([...s.autopilot.projectsWithEpicOn(noop)]).toEqual([epic.projectId]);
    s.tasks.move(child.id, { status: "done" }, "agent");
    s.tasks.update(epic.id, { archived: true }, "user");
    expect(s.autopilot.projectsWithEpicOn(noop).size).toBe(0);
  });

  it("doesn't look at a project for an archived epic that is on, in a real pass", async () => {
    const { s, engine, epic, child, task, checks } = withEpic();
    s.autopilot.setScope("epic", epic.id, "noop", { mode: "on" }, epic.projectId);
    s.tasks.move(child.id, { status: "done" }, "agent");
    s.tasks.update(epic.id, { archived: true }, "user");
    await settle(engine);
    expect(checks()).toBe(0);
    expect(s.tasks.summary(task.id).labels).toEqual([]);
  });

  it("never lets an epic switch on an automation that has no task, like Recurring tasks", async () => {
    const { s, engine, epic, runs } = withEpic();
    s.autopilot.setScope("epic", epic.id, "project_wide", { mode: "on" }, epic.projectId);
    await settle(engine);
    expect(runs("project_wide")).toEqual([]);

    // The project's own switch still works, and an epic's Off doesn't hold it back.
    s.autopilot.setScope("epic", epic.id, "project_wide", { mode: "off" }, epic.projectId);
    s.autopilot.setScope("project", epic.projectId, "project_wide", { mode: "on" });
    await settle(engine);
    expect(runs("project_wide")).toMatchObject([{ projectId: epic.projectId, taskId: null, status: "succeeded" }]);
  });

  it("ignores an epic from another project", () => {
    const { s, epic, other } = withEpic();
    const noop = s.autopilot.automations().find((a) => a.key === "noop")!;
    s.autopilot.setScope("epic", epic.id, "noop", { mode: "on" }, epic.projectId);
    expect(s.autopilot.resolve(noop, other.id, epic.id).enabled).toBe(false);
  });

  it("files a run under its epic until it ends, so the epic's button can spin", async () => {
    const { s, engine, epic, child, started } = withEpic();
    s.autopilot.setScope("epic", epic.id, "agent", { mode: "on" }, epic.projectId);
    await engine.pass();
    expect(s.autopilot.status().active).toMatchObject([{ taskId: child.id, epicId: epic.id }]);
    started[0]!.resolve({});
    await engine.idle();
    expect(s.autopilot.status().active).toEqual([]);
  });

  it("gives a loose task's run no epic", async () => {
    const { s, engine, task, started } = setup();
    s.autopilot.setScope("project", task.projectId, "agent", { mode: "on" });
    await engine.pass();
    expect(s.autopilot.status().active).toMatchObject([{ taskId: task.id, epicId: null }]);
    started[0]!.resolve({});
    await engine.idle();
  });
});

describe("candidates", () => {
  it("files a task's run under the task's project, so that project's Off switch holds", async () => {
    const { s, engine, task, other, runs } = setup();
    const b = s.tasks.create({ projectId: other.id, title: "Two", plan });
    s.autopilot.setScope("board", null, "stray", { mode: "on" });
    s.autopilot.setScope("project", task.projectId, "stray", { mode: "off" });
    await settle(engine);
    expect(runs("stray").map((r) => [r.taskId, r.projectId])).toEqual([[b.id, other.id]]);
  });
});

describe("runs", () => {
  it("records a run, acts, logs it under the autopilot actor and dedupes the next pass", async () => {
    const { s, engine, task, runs, events } = setup();
    s.autopilot.setScope("project", task.projectId, "noop", { mode: "on" });
    await settle(engine);
    const [run] = runs("noop");
    expect(run).toMatchObject({ status: "succeeded", taskId: task.id, dedupeKey: `noop:${task.id}`, dryRun: false });
    expect(s.tasks.summary(task.id).labels).toEqual(["touched"]);
    const activity = s.tasks.detail(task.id).events.filter((e) => e.type === "autopilot_run");
    expect(activity.map((e) => [e.actor, e.payload.status])).toEqual([
      ["autopilot", "running"],
      ["autopilot", "succeeded"],
    ]);
    expect(events.some((e) => e.type === "autopilot.changed")).toBe(true);

    await settle(engine);
    expect(runs("noop")).toHaveLength(1);
  });

  it("in dry-run records what it would do and nothing else, then runs for real once dry-run is off", async () => {
    const { s, engine, task, runs } = setup();
    s.autopilot.updateEngine({ dryRun: true });
    s.autopilot.setScope("project", task.projectId, "noop", { mode: "on" });
    await settle(engine);
    await settle(engine);
    expect(runs("noop")).toMatchObject([{ status: "skipped", dryRun: true, summary: `Would touch #${task.number}` }]);
    expect(s.tasks.summary(task.id).labels).toEqual([]);

    s.autopilot.updateEngine({ dryRun: false });
    await settle(engine);
    expect(
      runs("noop")
        .map((r) => r.status)
        .sort(),
    ).toEqual(["skipped", "succeeded"]);
  });

  it("starts nothing while paused, and lets a run already going finish", async () => {
    const { s, engine, task, runs, started } = setup();
    s.autopilot.setScope("project", task.projectId, "agent", { mode: "on" });
    await engine.pass();
    expect(runs("agent")).toMatchObject([{ status: "running" }]);

    expect(s.autopilot.setPaused(true)).toMatchObject({ paused: true, active: [{ status: "running" }] });
    s.tasks.create({ projectId: task.projectId, title: "Two", plan });
    s.autopilot.setScope("project", task.projectId, "noop", { mode: "on" });
    await engine.pass();
    started[0]!.resolve({ runner: "fake", costUsd: 0.5 });
    await engine.idle();
    expect(runs("agent")).toMatchObject([{ status: "succeeded", runner: "fake", costUsd: 0.5 }]);
    expect(runs("noop")).toEqual([]);

    s.autopilot.setPaused(false);
    await engine.pass();
    expect(runs("noop")).toHaveLength(2);
    started[1]!.resolve({});
    await engine.idle();
  });
});

describe("preview", () => {
  it("records what one automation would do while another in the same project runs for real", async () => {
    const { s, engine, task, runs, started } = setup();
    s.autopilot.setScope("board", null, "noop", { mode: "preview" });
    s.autopilot.setScope("board", null, "agent", { mode: "on" });
    // The agent's run waits on the runner, so the pass is awaited, not the engine's idle.
    await engine.pass();
    expect(runs("noop")).toMatchObject([{ status: "skipped", dryRun: true, summary: `Would touch #${task.number}` }]);
    expect(s.tasks.summary(task.id).labels).toEqual([]);
    expect(runs("agent")).toMatchObject([{ dryRun: false }]);
    expect(started).toHaveLength(1);
    started[0]!.resolve({});
    await engine.idle();
  });

  it("previews per scope: a project in Preview under a board that is on, and an epic in Preview in a live project", async () => {
    const { s, engine, project, other, task, runs } = setup();
    const b = s.tasks.create({ projectId: other.id, title: "Two", plan });
    const child = s.tasks.create({ projectId: project.id, title: "In the epic", plan });
    const epic = s.tasks.createEpic({ projectId: project.id, title: "Epic" }, [child.id], "agent");
    s.autopilot.setScope("board", null, "noop", { mode: "on" });
    s.autopilot.setScope("project", other.id, "noop", { mode: "preview" });
    s.autopilot.setScope("epic", epic.id, "noop", { mode: "preview" }, project.id);
    await settle(engine);
    const byTask = new Map(runs("noop").map((r) => [r.taskId, r.dryRun]));
    expect(byTask.get(task.id)).toBe(false);
    expect(byTask.get(b.id)).toBe(true);
    expect(byTask.get(child.id)).toBe(true);
  });

  it("hands a check that only previews a dry run, and one with a live scope a real one", async () => {
    const { s, engine, project, other } = setup();
    const seen: { engine: boolean; projects: [string, boolean][] }[] = [];
    const spy = s.autopilot.automations().find((a) => a.key === "project_wide")!;
    const check = spy.check.bind(spy);
    spy.check = (ctx) => {
      seen.push({ engine: ctx.engine.dryRun, projects: ctx.projects.map((p) => [p.project.id, p.dryRun]) });
      return check(ctx);
    };
    s.autopilot.setScope("board", null, "project_wide", { mode: "preview" });
    await settle(engine);
    expect(seen.at(-1)).toEqual({
      engine: true,
      projects: [
        [project.id, true],
        [other.id, true],
      ],
    });
    s.autopilot.setScope("project", other.id, "project_wide", { mode: "on" });
    await settle(engine);
    expect(seen.at(-1)).toEqual({
      engine: false,
      projects: [
        [project.id, true],
        [other.id, false],
      ],
    });
  });

  it("runs for real once switched from Preview to On, deduped apart from what it previewed", async () => {
    const { s, engine, task, runs } = setup();
    s.autopilot.setScope("project", task.projectId, "noop", { mode: "preview" });
    await settle(engine);
    s.autopilot.setScope("project", task.projectId, "noop", { mode: "on" });
    await settle(engine);
    expect(runs("noop").map((r) => r.dryRun)).toEqual(expect.arrayContaining([false, true]));
    expect(runs("noop")).toHaveLength(2);
    expect(s.tasks.summary(task.id).labels).toEqual(["touched"]);
  });

  it("counts each automation's would-be runs over the last week in the overview", async () => {
    const { s, engine } = setup();
    s.autopilot.setScope("board", null, "noop", { mode: "preview" });
    await settle(engine);
    expect(s.autopilot.overview().previewRuns).toEqual([{ automation: "noop", count: 1 }]);
  });
});

describe("limits", () => {
  it("runs one agent at a time by default and picks the next up once it finishes", async () => {
    const { s, engine, task, runs, started } = setup();
    s.tasks.create({ projectId: task.projectId, title: "Two", plan });
    s.autopilot.setScope("board", null, "agent", { mode: "on" });
    await engine.pass();
    expect(runs("agent")).toHaveLength(1);
    expect(s.autopilot.status().active).toHaveLength(1);

    started[0]!.resolve({});
    await engine.idle();
    await engine.pass();
    expect(
      runs("agent")
        .map((r) => r.status)
        .sort(),
    ).toEqual(["running", "succeeded"]);
    started[1]!.resolve({});
    await engine.idle();
  });

  it("holds agent runs, but not other automations, in quiet hours", async () => {
    let clock = new Date();
    clock.setHours(23, 0, 0, 0);
    const { s, engine, task, runs, started } = setup({ now: () => clock });
    s.autopilot.setScope("board", null, "agent", { mode: "on" });
    s.autopilot.setScope("board", null, "noop", { mode: "on" });
    s.autopilot.updateEngine({ quietHours: { enabled: true, start: "22:00", end: "07:00" } });
    await settle(engine);
    expect(runs("agent")).toEqual([]);
    expect(runs("noop")).toHaveLength(1);

    clock = new Date(clock);
    clock.setHours(12);
    await engine.pass();
    expect(runs("agent")).toMatchObject([{ taskId: task.id, status: "running" }]);
    started[0]!.resolve({});
    await engine.idle();

    // Quiet hours switched off: the window no longer applies.
    clock.setHours(23);
    s.tasks.create({ projectId: task.projectId, title: "Two", plan });
    s.autopilot.updateEngine({ quietHours: { enabled: false } });
    await engine.pass();
    expect(runs("agent")).toHaveLength(2);
    started[1]!.resolve({});
    await engine.idle();
  });

  it("stops starting agent runs at the daily run cap and the daily spend cap", async () => {
    const { s, engine, task, runs, started } = setup();
    s.tasks.create({ projectId: task.projectId, title: "Two", plan });
    s.autopilot.updateEngine({ maxConcurrent: 5, dailyRunCap: 1 });
    s.autopilot.setScope("board", null, "agent", { mode: "on" });
    await engine.pass();
    started[0]!.resolve({ costUsd: 3 });
    await engine.idle();
    await engine.pass();
    expect(runs("agent")).toHaveLength(1);

    s.autopilot.updateEngine({ dailyRunCap: null, dailySpendCapUsd: 3 });
    await engine.pass();
    expect(runs("agent")).toHaveLength(1);

    s.autopilot.updateEngine({ dailySpendCapUsd: 10 });
    await engine.pass();
    expect(runs("agent")).toHaveLength(2);
    started[1]!.resolve({});
    await engine.idle();
  });
});

describe("failures and attention", () => {
  it("records a run's outcome even when the listener for ended runs throws", async () => {
    const { s, engine, runs, started } = setup({
      runEnded: () => {
        throw new Error("listener broke");
      },
    });
    s.autopilot.setScope("board", null, "agent", { mode: "on" });
    await engine.pass();
    started[0]!.resolve({});
    await engine.idle();
    expect(runs("agent")).toMatchObject([{ status: "succeeded", error: null }]);
  });

  it("tells whoever is listening that a run ended, finished or failed, with its session", async () => {
    const ended: Array<[string, string | null]> = [];
    const { s, engine, task, runs, started } = setup({ runEnded: (run) => ended.push([run.status, run.sessionId]) });
    s.autopilot.setScope("board", null, "agent", { mode: "on" });
    await engine.pass();
    started[0]!.update({ runner: "headless", sessionId: "s-1" });
    expect(ended).toEqual([]);
    started[0]!.resolve({});
    await engine.idle();
    expect(ended).toEqual([["succeeded", "s-1"]]);

    s.tasks.create({ projectId: task.projectId, title: "Two", plan });
    await engine.pass();
    started[1]!.update({ runner: "headless", sessionId: "s-2" });
    started[1]!.reject(new Error("no runner today"));
    await engine.idle();
    expect(ended).toEqual([
      ["succeeded", "s-1"],
      ["failed", "s-2"],
    ]);
    expect(runs("agent")).toHaveLength(2);
  });

  it("fails a run whose action throws, flags the task, and clears the flag when the task moves", async () => {
    const { s, engine, task, runs, started } = setup();
    s.autopilot.setScope("board", null, "agent", { mode: "on" });
    await engine.pass();
    // What the runner recorded before failing stays on the run.
    started[0]!.update({ runner: "headless", sessionId: "s-1", worktreePath: "/wt/1" });
    expect(runs("agent")).toMatchObject([{ status: "running", sessionId: "s-1" }]);
    started[0]!.reject(new Error("no runner today"));
    await engine.idle();
    expect(runs("agent")).toMatchObject([
      { status: "failed", error: "no runner today", needsAttention: true, runner: "headless", worktreePath: "/wt/1" },
    ]);
    expect(s.tasks.summary(task.id).attention).toContainEqual(
      expect.objectContaining({
        kind: "autopilot",
        severity: "warning",
        message: "no runner today",
      }),
    );

    // Not retried: the dedupe key already has a run.
    await settle(engine);
    expect(runs("agent")).toHaveLength(1);

    s.tasks.move(task.id, { status: "in_progress" }, "user");
    expect(s.tasks.summary(task.id).attention.map((a) => a.kind)).not.toContain("autopilot");
  });

  it("lists a failed run in the overview's Needs you until it is dismissed, with today's runs and the last run", async () => {
    const { s, engine, task, started } = setup();
    s.autopilot.setScope("board", null, "agent", { mode: "on" });
    await engine.pass();
    started[0]!.reject(new Error("no runner today"));
    await engine.idle();
    const overview = s.autopilot.overview();
    expect(overview.needsYou).toMatchObject([
      {
        kind: "failed_run",
        title: "Agent",
        task: `#${s.tasks.summary(task.id).number} One`,
        run: { error: "no runner today" },
      },
    ]);
    expect(overview.today.agentRuns).toBe(1);
    expect(overview.lastRuns).toMatchObject([{ automation: "agent", status: "failed" }]);
    // Every automation is listed under the user's own group unless it names one.
    expect(overview.automations.map((a) => a.group)).toEqual(["yours", "yours", "yours", "yours"]);

    s.autopilot.dismiss(overview.needsYou[0]!.kind === "failed_run" ? overview.needsYou[0]!.run.id : "", "user");
    expect(s.autopilot.overview().needsYou).toEqual([]);
  });

  describe("Needs you", () => {
    beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
    afterEach(() => void vi.useRealTimers());
    const tick = () => vi.setSystemTime(Date.now() + 1000);

    it("lists the failure that still flags a task, not a newer one a later success cleared", () => {
      const { s, task } = setup();
      const run = (automation: string, key: string, result: Parameters<typeof s.autopilot.finish>[1]) => {
        tick();
        const recorded = s.autopilot.record({
          automation,
          candidate: { dedupeKey: key, summary: key, taskId: task.id },
          dryRun: false,
        })!;
        s.autopilot.start(recorded.id);
        tick();
        return s.autopilot.finish(recorded.id, result);
      };
      const standing = run("noop", "noop:1", { status: "failed", error: "noop broke", needsAttention: true });
      run("agent", "agent:1", { status: "failed", error: "agent broke", needsAttention: true });
      run("agent", "agent:2", {});
      expect(s.autopilot.overview().needsYou).toMatchObject([{ kind: "failed_run", run: { id: standing.id } }]);
    });

    it("lists drafts after failed runs and automations missing setup last, leaving out expired drafts", () => {
      const { s } = setup();
      const draft = (name: string) =>
        s.customAutomations.draft(
          {
            automation: {
              name,
              trigger: { kind: "status_change", to: "review" },
              action: { kind: "agent", prompt: "Summarise it." },
            },
          },
          "claude-code",
        );
      draft("Old draft");
      vi.setSystemTime(Date.now() + 30 * 86_400_000);
      const fresh = draft("Fresh draft");
      s.customAutomations.create({
        name: "Triage",
        trigger: { kind: "status_change", to: "review" },
        action: { kind: "agent", prompt: "Triage it.", slots: [{ name: "tracker", label: "Tracker search" }] },
      });
      expect(s.autopilot.overview().needsYou).toMatchObject([
        { kind: "draft", draftId: fresh.id, name: "Fresh draft", createdBy: "claude-code" },
        { kind: "setup", title: "Triage", reason: expect.stringContaining("Tracker search") },
      ]);
    });
  });

  describe("on a frozen clock", () => {
    // Fast runners finish a failure and a move inside one millisecond; the order must still tell them apart.
    beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
    afterEach(() => void vi.useRealTimers());

    it("clears the flag when the task moves in the same millisecond the run failed", async () => {
      const { s, engine, task, started } = setup();
      s.autopilot.setScope("board", null, "agent", { mode: "on" });
      await engine.pass();
      started[0]!.reject(new Error("no runner today"));
      await engine.idle();
      const kinds = () => s.tasks.summary(task.id).attention.map((a) => a.kind);
      expect(kinds()).toContain("autopilot");

      s.tasks.move(task.id, { status: "in_progress" }, "user");
      expect(kinds()).not.toContain("autopilot");
    });

    it("clears the flag when the task is closed in the same millisecond the run failed", async () => {
      const { s, engine, task, started } = setup();
      s.autopilot.setScope("board", null, "agent", { mode: "on" });
      await engine.pass();
      started[0]!.reject(new Error("no runner today"));
      await engine.idle();

      s.tasks.close(task.id, { resolution: "wont_do" }, "user");
      expect(s.tasks.summary(task.id).attention.map((a) => a.kind)).not.toContain("autopilot");
    });

    it("only steps a status change past a flag that still stands, not a dismissed one", async () => {
      const { s, project } = setup();
      const flagged = (title: string) => {
        const task = s.tasks.create({ projectId: project.id, title, plan });
        const run = s.autopilot.record({
          automation: "agent",
          candidate: { dedupeKey: `k:${task.id}`, summary: "start it", taskId: task.id, projectId: project.id },
          dryRun: false,
        })!;
        s.autopilot.start(run.id);
        s.autopilot.finish(run.id, { status: "failed", error: "boom", needsAttention: true });
        return { task, run };
      };
      const kept = flagged("Kept").task;
      const dismissed = flagged("Dismissed");
      s.autopilot.dismiss(dismissed.run.id, "user");

      const at = new Date().toISOString();
      for (const task of [kept, dismissed.task]) s.tasks.move(task.id, { status: "in_progress" }, "user");
      expect(s.tasks.summary(kept.id).statusChangedAt > at).toBe(true);
      expect(s.tasks.summary(dismissed.task.id).statusChangedAt).toBe(at);
    });

    it("keeps a flag raised in the same millisecond as the task's last status change", async () => {
      const { s, engine, task, started } = setup();
      s.tasks.move(task.id, { status: "in_progress" }, "user");
      s.tasks.move(task.id, { status: "planned" }, "user");
      s.autopilot.setScope("board", null, "agent", { mode: "on" });
      await engine.pass();
      started[0]!.reject(new Error("no runner today"));
      await engine.idle();
      expect(s.tasks.summary(task.id).attention.map((a) => a.kind)).toContain("autopilot");
    });
  });

  it("keeps a flag its runner raised while the run went on, however the action ends", () => {
    const { s, task } = setup();
    const run = s.autopilot.record({
      automation: "agent",
      candidate: { dedupeKey: "agent:guard", summary: "start it", taskId: task.id, projectId: task.projectId },
      dryRun: false,
    })!;
    s.autopilot.start(run.id);
    // A replaced push guard (runner.ts guardReplaced).
    s.autopilot.update(run.id, { needsAttention: true });
    expect(s.autopilot.finish(run.id, { summary: "Started", needsAttention: false }).needsAttention).toBe(true);
  });

  it("records the folder a run starts in: its project's, found through its task when the run names no project", () => {
    const { s, task } = setup();
    const recordAndStart = (dedupeKey: string, projectId: string | undefined, taskId: string | undefined) => {
      const run = s.autopilot.record({
        automation: "agent",
        candidate: { dedupeKey, summary: "start it", taskId, projectId },
        dryRun: false,
      })!;
      expect(run.checkoutPath ?? null).toBeNull();
      return s.autopilot.start(run.id);
    };
    expect(recordAndStart("agent:a", task.projectId, task.id).checkoutPath).toBe("/work/alpha");
    expect(recordAndStart("agent:b", undefined, task.id).checkoutPath).toBe("/work/alpha");
    expect(s.autopilot.runsForTask(task.id).map((r) => r.checkoutPath)).toEqual(["/work/alpha", "/work/alpha"]);
    // A project with no folder (a General task, a task-less digest) has none to name.
    const general = s.projects.create({ title: "Notes" });
    expect(recordAndStart("agent:c", general.id, undefined).checkoutPath).toBeNull();
    expect(recordAndStart("agent:d", undefined, undefined).checkoutPath).toBeNull();
  });

  it("clears the flag when a later run of the same automation succeeds, not another automation's", async () => {
    const { s, engine, task, started } = setup();
    s.autopilot.setScope("board", null, "agent", { mode: "on" });
    await engine.pass();
    started[0]!.reject(new Error("boom"));
    await engine.idle();
    const kinds = () => s.tasks.summary(task.id).attention.map((a) => a.kind);
    expect(kinds()).toContain("autopilot");

    s.autopilot.setScope("board", null, "noop", { mode: "on" });
    await settle(engine);
    expect(kinds()).toContain("autopilot");

    const again = s.autopilot.record({
      automation: "agent",
      candidate: { dedupeKey: "agent:again", summary: "start it", taskId: task.id, projectId: task.projectId },
      dryRun: false,
    })!;
    s.autopilot.start(again.id);
    s.autopilot.finish(again.id, {});
    expect(kinds()).not.toContain("autopilot");
  });

  describe("runs a restart left going", () => {
    const strand = (
      s: ReturnType<typeof setup>["s"],
      task: { id: string; projectId: string },
      dedupeKey: string,
      automation = "review_prs",
    ) => {
      const run = s.autopilot.record({
        automation,
        candidate: { dedupeKey, summary: "start it", taskId: task.id, projectId: task.projectId },
        dryRun: false,
      })!;
      s.autopilot.start(run.id);
      return run;
    };

    it("are failed and retried once: key retired, no flag, the work free for the engine", () => {
      const { s, task } = setup();
      const run = strand(s, task, "k");
      expect(s.autopilot.recover().ended).toBe(1);
      expect(s.autopilot.runsForTask(task.id)).toMatchObject([
        {
          status: "failed",
          dedupeKey: `retried:${run.id}:k`,
          needsAttention: false,
          error: "The board restarted while this run was going",
        },
      ]);
      expect(s.tasks.summary(task.id).attention.map((a) => a.kind)).not.toContain("autopilot");
      expect(
        s.tasks.detail(task.id).events.find((e) => e.type === "autopilot_run" && e.payload.status === "retried"),
      ).toMatchObject({ actor: "autopilot", payload: { reason: "restart" } });
      expect(s.autopilot.status().active).toEqual([]);
      expect(s.autopilot.recover().ended).toBe(0);
      // The key is free again, so the engine acts on the work once more.
      expect(strand(s, task, "k").dedupeKey).toBe("k");
    });

    it("are flagged when a restart already cut the same work short", () => {
      const { s, task } = setup();
      strand(s, task, "k");
      s.autopilot.recover();
      const again = strand(s, task, "k");
      expect(s.autopilot.recover().ended).toBe(1);
      expect(s.autopilot.runsForTask(task.id)[0]).toMatchObject({
        id: again.id,
        status: "failed",
        dedupeKey: "k",
        needsAttention: true,
      });
      expect(s.tasks.summary(task.id).attention.map((a) => a.kind)).toContain("autopilot");
      // Other work on the task is not capped by it.
      strand(s, task, "other");
      s.autopilot.recover();
      expect(s.autopilot.runsForTask(task.id)[0]).toMatchObject({ needsAttention: false });
    });

    it("are flagged, not retried, once a later run of the automation has made them history", () => {
      const { s, task } = setup();
      const old = strand(s, task, "old");
      const newer = strand(s, task, "newer");
      s.autopilot.finish(newer.id, {});
      s.autopilot.recover();
      expect(s.autopilot.runsForTask(task.id).find((r) => r.id === old.id)).toMatchObject({
        dedupeKey: "old",
        needsAttention: true,
      });
    });

    it("are all retried when several were stranded together", () => {
      const { s, task } = setup();
      const a = strand(s, task, "a");
      const b = strand(s, task, "b");
      expect(s.autopilot.recover().ended).toBe(2);
      expect(s.autopilot.runsForTask(task.id)).toMatchObject([
        { dedupeKey: `retried:${b.id}:b`, needsAttention: false },
        { dedupeKey: `retried:${a.id}:a`, needsAttention: false },
      ]);
    });

    it("are flagged, not retried, unless they redo their work safely (an agent launch may have started)", () => {
      const { s, task } = setup();
      strand(s, task, "start:t", "start_planned");
      s.autopilot.recover();
      expect(s.autopilot.runsForTask(task.id)[0]).toMatchObject({ dedupeKey: "start:t", needsAttention: true });
    });
  });

  it("acts again on a failed run once it is retried, clearing its flag", async () => {
    const { s, engine, task, started } = setup();
    s.autopilot.setScope("board", null, "agent", { mode: "on" });
    await engine.pass();
    expect(started).toHaveLength(1);
    // Failed and flagged, and its key keeps the engine away.
    started[0]!.reject(new Error("the board restarted"));
    await engine.idle();
    await engine.pass();
    expect(started).toHaveLength(1);
    const failed = s.autopilot.runsForTask(task.id)[0]!;
    expect(s.tasks.summary(task.id).attention.map((a) => a.kind)).toContain("autopilot");

    const retried = s.autopilot.retry(failed.id, "orchestrator");
    expect(retried).toMatchObject({ dedupeKey: `retried:${failed.id}:agent:${task.id}`, needsAttention: false });
    expect(s.tasks.summary(task.id).attention.map((a) => a.kind)).not.toContain("autopilot");
    expect(
      s.tasks.detail(task.id).events.find((e) => e.type === "autopilot_run" && e.payload.status === "retried"),
    ).toMatchObject({ actor: "orchestrator" });
    await engine.pass();
    expect(started).toHaveLength(2);
    expect(started[1]!.run.dedupeKey).toBe(`agent:${task.id}`);

    expect(() => s.autopilot.retry(failed.id, "user")).toThrow("already been retried");
    expect(() => s.autopilot.retry(started[1]!.run.id, "user")).toThrow("still going");
    started[1]!.resolve({});
    await engine.idle();
    expect(() => s.autopilot.retry(started[1]!.run.id, "user")).toThrow("succeeded");
  });

  describe("dismissing a flag", () => {
    it("lifts the flag but keeps the run as it was, so the engine doesn't act on it again", async () => {
      const { s, engine, task, runs, started } = setup();
      s.autopilot.setScope("board", null, "agent", { mode: "on" });
      await engine.pass();
      started[0]!.reject(new Error("no runner today"));
      await engine.idle();
      const failed = runs("agent")[0]!;
      const kinds = () => s.tasks.summary(task.id).attention.map((a) => a.kind);
      expect(kinds()).toContain("autopilot");

      const dismissed = s.autopilot.dismiss(failed.id, "user");
      expect(dismissed).toMatchObject({ status: "failed", needsAttention: true, dedupeKey: failed.dedupeKey });
      expect(dismissed.dismissedAt).not.toBeNull();
      expect(kinds()).not.toContain("autopilot");
      expect(
        s.tasks.detail(task.id).events.find((e) => e.type === "autopilot_run" && e.payload.status === "dismissed"),
      ).toMatchObject({ actor: "user" });

      // Not a retry: the dedupe key still has its run.
      await settle(engine);
      expect(started).toHaveLength(1);
      expect(runs("agent")).toHaveLength(1);
    });

    it("lets a later flagged run raise the flag again", async () => {
      const { s, engine, task, started } = setup();
      s.autopilot.setScope("board", null, "agent", { mode: "on" });
      await engine.pass();
      started[0]!.reject(new Error("boom"));
      await engine.idle();
      s.autopilot.dismiss(s.autopilot.runsForTask(task.id)[0]!.id, "user");
      const kinds = () => s.tasks.summary(task.id).attention.map((a) => a.kind);
      expect(kinds()).not.toContain("autopilot");

      const again = s.autopilot.record({
        automation: "agent",
        candidate: { dedupeKey: "agent:again", summary: "start it", taskId: task.id, projectId: task.projectId },
        dryRun: false,
      })!;
      s.autopilot.start(again.id);
      s.autopilot.finish(again.id, { status: "failed", error: "again", needsAttention: true });
      expect(s.tasks.summary(task.id).attention).toContainEqual(
        expect.objectContaining({
          kind: "autopilot",
          severity: "warning",
          message: "again",
        }),
      );
    });

    it("lifts every flagged run of the task, so an older one doesn't take the dismissed one's place", () => {
      const { s, task } = setup();
      const flagged = (key: string, error: string) => {
        const run = s.autopilot.record({
          automation: "agent",
          candidate: { dedupeKey: key, summary: "start it", taskId: task.id, projectId: task.projectId },
          dryRun: false,
        })!;
        s.autopilot.start(run.id);
        return s.autopilot.finish(run.id, { status: "failed", error, needsAttention: true });
      };
      flagged("older", "first");
      const latest = flagged("newer", "second");
      // Which message wins is a tie when both runs land in one millisecond; only that the flag stands matters here.
      expect(s.tasks.summary(task.id).attention.map((r) => r.kind)).toContain("autopilot");

      s.autopilot.dismiss(latest.id, "user");
      expect(s.tasks.summary(task.id).attention.map((a) => a.kind)).not.toContain("autopilot");
    });

    it("refuses a run that isn't flagged or whose flag no longer stands, and dismissing twice changes nothing", async () => {
      const { s, engine, task, started } = setup();
      s.autopilot.setScope("board", null, "agent", { mode: "on" });
      await engine.pass();
      const running = started[0]!.run;
      expect(() => s.autopilot.dismiss(running.id, "user")).toThrow("isn't flagged");
      started[0]!.reject(new Error("boom"));
      await engine.idle();
      const failed = s.autopilot.runsForTask(task.id)[0]!;
      const dismissed = s.autopilot.dismiss(failed.id, "user");
      expect(s.autopilot.dismiss(failed.id, "user")).toEqual(dismissed);
      expect(() => s.autopilot.dismiss("nope", "user")).toThrow("not found");

      const moved = s.tasks.create({ projectId: task.projectId, title: "Moved", plan });
      const stale = s.autopilot.record({
        automation: "agent",
        candidate: { dedupeKey: "stale", summary: "start it", taskId: moved.id, projectId: moved.projectId },
        dryRun: false,
      })!;
      s.autopilot.start(stale.id);
      s.autopilot.finish(stale.id, { status: "failed", error: "boom", needsAttention: true });
      s.tasks.move(moved.id, { status: "in_progress" }, "user");
      expect(() => s.autopilot.dismiss(stale.id, "user")).toThrow("no longer stands");
    });
  });
});

describe("events", () => {
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("passes after board changes, but not after changes it made itself", async () => {
    const { s, engine, task, checks } = setup();
    s.autopilot.setScope("board", null, "noop", { mode: "on" });
    engine.start();
    await wait(40);
    await engine.idle();
    expect(checks()).toBe(1);
    // The action relabelled the task; that change started no pass.
    expect(s.tasks.summary(task.id).labels).toEqual(["touched"]);
    await wait(40);
    expect(checks()).toBe(1);

    s.tasks.update(task.id, { title: "Renamed" }, "user");
    await wait(40);
    await engine.idle();
    expect(checks()).toBe(2);
  });
});

describe("waking", () => {
  it("tells the held tasks' freshness the board woke when its passes stop for longer than two ticks", async () => {
    let at = Date.UTC(2026, 0, 5, 10);
    const woke: Date[] = [];
    const h = createTestHarness();
    const engine = createAutopilotEngine({
      services: () => h.services,
      bus: h.bus,
      now: () => new Date(at),
      tickMs: 60_000,
      freshness: { woke: (when) => woke.push(when), round: () => {}, settled: () => true },
      log: { warn: () => {} },
    });
    engines.push(engine);
    // The first pass is boot, which the freshness counts already.
    await settle(engine);
    at += 90_000;
    await settle(engine);
    expect(woke).toEqual([]);
    at += 8 * 3_600_000;
    await settle(engine);
    expect(woke).toEqual([new Date(at)]);
  });
});

describe("rate limits", () => {
  /**
   * An automation that works on a PR's host, as Review PRs does: a task titled "GHE …" is on ghe.example.com, any other
   * on github.com. While a host is in `limited`, its action fails as `requireSignedIn` does on a used-up limit.
   */
  function setupLimited() {
    let clock = new Date("2026-11-28T19:28:00Z");
    const limited = new Map<string, string | null>();
    const acted: string[] = [];
    const hosted = defineAutomation({
      key: "hosted",
      title: "Hosted",
      description: "Works on each Planned task's PR host.",
      needsAgent: false,
      schema: z.object({}),
      fields: [],
      defaults: {},
      check: ({ services, projects }) =>
        projects.flatMap(({ project }) =>
          services.tasks
            .summaries({ projectId: project.id, status: "planned" })
            .filter((t) => t.kind !== "epic")
            .map((t) => ({
              dedupeKey: `hosted:${t.id}`,
              summary: `review #${t.number}`,
              taskId: t.id,
              gitHost: t.title.startsWith("GHE") ? "ghe.example.com" : "github.com",
            })),
        ),
      act: (candidate) => {
        const host = candidate.gitHost!;
        if (limited.has(host)) {
          const resetAt = limited.get(host) ?? null;
          // Rethrown around the host's error, as Review PRs does after its tries.
          throw new Error("after 3 tries", {
            cause: new AppError("CONFLICT", rateLimitMessage("GitHub", host, resetAt), {
              rateLimit: { host, resetAt },
            }),
          });
        }
        acted.push(candidate.taskId!);
        return {};
      },
    });
    const h = createTestHarness({ integrations: { automations: [hosted] } });
    const engine = createAutopilotEngine({
      services: () => h.services,
      bus: h.bus,
      debounceMs: 5,
      tickMs: 1_000_000,
      now: () => clock,
      log: { warn: () => {} },
    });
    engines.push(engine);
    const s = h.services;
    const project = s.projects.create({ title: "Alpha", workspaceRoot: "/work/alpha" });
    s.autopilot.setScope("board", null, "hosted", { mode: "on" });
    const runs = () => s.autopilot.runsForProject(project.id).filter((r) => r.automation === "hosted");
    return {
      s,
      engine,
      project,
      limited,
      acted,
      runs,
      setClock: (iso: string) => {
        clock = new Date(iso);
      },
    };
  }

  it("defers #223's run to the reset with no flag, holds the host's other work, and does it all after", async () => {
    const { s, engine, project, limited, acted, runs, setClock } = setupLimited();
    const first = s.tasks.create({ projectId: project.id, title: "One", plan });
    limited.set("github.com", "2026-11-28T19:54:00.000Z");
    await settle(engine);

    const [deferred] = runs();
    expect(deferred).toMatchObject({
      status: "skipped",
      deferred: "rate_limited",
      needsAttention: false,
      error: null,
      output: { rateLimitedHost: "github.com", retryAt: "2026-11-28T19:54:00.000Z" },
    });
    expect(deferred!.summary).toBe(
      `review #${first.number}: waiting for GitHub's API rate limit on github.com to reset at ${clockTime("2026-11-28T19:54:00.000Z")}`,
    );
    expect(s.autopilot.isAutoPaused("hosted", project.id)).toBe(false);

    // Until the reset, new work on github.com waits unrecorded; work on another host goes ahead.
    const second = s.tasks.create({ projectId: project.id, title: "Two", plan });
    const ghe = s.tasks.create({ projectId: project.id, title: "GHE one", plan });
    setClock("2026-11-28T19:40:00Z");
    await settle(engine);
    expect(runs().map((r) => r.taskId)).not.toContain(second.id);
    expect(acted).toEqual([ghe.id]);

    // After the reset the deferred run is history (its key retired) and both tasks are done.
    limited.clear();
    setClock("2026-11-28T19:54:10Z");
    await settle(engine);
    expect(s.autopilot.runsForTask(first.id)).toEqual([
      expect.objectContaining({ status: "succeeded", dedupeKey: `hosted:${first.id}` }),
      expect.objectContaining({ deferred: "rate_limited", dedupeKey: expect.stringMatching(/^retried:/) }),
    ]);
    expect(acted).toEqual([ghe.id, first.id, second.id]);
    const retried = s.tasks
      .detail(first.id)
      .events.find((e) => e.type === "autopilot_run" && e.payload.status === "retried");
    expect(retried?.payload).toMatchObject({ reason: "rate_limit" });
    expect(autopilotRunEventText(retried!.payload)).toMatch(/will try again, now that the API rate limit has reset/);
  });

  it("waits RATE_LIMIT_FALLBACK_MS when the host didn't say when the limit resets", async () => {
    const { s, engine, project, limited, runs } = setupLimited();
    s.tasks.create({ projectId: project.id, title: "One", plan });
    limited.set("github.com", null);
    await settle(engine);
    expect(runs()[0]?.output).toMatchObject({
      retryAt: new Date(Date.parse("2026-11-28T19:28:00Z") + RATE_LIMIT_FALLBACK_MS).toISOString(),
    });
  });
});
