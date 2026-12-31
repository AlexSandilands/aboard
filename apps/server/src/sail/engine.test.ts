import {
  sailRunEventText,
  clockTime,
  rateLimitMessage,
  SAIL_AUTO_ARCHIVE,
  SAIL_FIX_PRS,
  type SailRun,
  type PlanInput,
} from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createRepos } from "../db/repos/index.ts";
import { AppError } from "../errors.ts";
import { SAIL_ENGINE_KEY } from "../services/sailKeys.ts";
import { nextMillisecond } from "../test/clock.ts";
import { createTestHarness } from "../test/harness.ts";
import { createSailEngine, RATE_LIMIT_FALLBACK_MS, type SailEngine } from "./engine.ts";
import {
  defineAutomation,
  MachineWaitError,
  type Candidate,
  type CheckContext,
  type Runner,
  type RunnerResult,
  type RunPatch,
} from "./types.ts";

const plan: PlanInput = { phases: [{ title: "Do", steps: [{ title: "it" }] }] };

/**
 * The key of the stand-in agent automation. Cortex has switches for an agent automation only where a machine runs it
 * (`runsFromCloud`), so it takes the key of one, Fix PRs, whose runs Cortex decides and sends to the task's machine.
 */
const AGENT = SAIL_FIX_PRS;

/** One candidate per Planned task (not an epic, which rolls up from its tasks) in the projects where the automation is on. */
const plannedCandidates = (key: string, { services, projects }: CheckContext<unknown>): Candidate[] =>
  projects.flatMap(({ project }) =>
    services.tasks
      .summaries({ projectId: project.id, status: "planned" })
      .filter((t) => t.kind !== "epic")
      .map((t) => ({ dedupeKey: `${key}:${t.id}`, summary: `touch #${t.number}`, taskId: t.id })),
  );

interface Deferred {
  run: SailRun;
  resolve(patch: RunPatch): void;
  reject(error: Error): void;
  /** What the engine gave the runner to record details while the run goes. */
  update: (patch: RunPatch) => void;
}

function setup(opts: { now?: () => Date; runEnded?: (run: SailRun) => void } = {}) {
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
    key: AGENT,
    title: "Agent",
    description: "Starts an agent on Planned tasks.",
    needsAgent: true,
    schema: z.object({}),
    fields: [],
    defaults: {},
    check: (ctx) => plannedCandidates(AGENT, ctx),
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
  const engine = createSailEngine({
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
  const project = s.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
  const other = s.projects.create({ title: "Beta", repository: "github.com/acme/beta" });
  const task = s.tasks.create({ projectId: project.id, title: "One", plan });
  const runs = (automation?: string) =>
    [...s.sail.runsForProject(project.id), ...s.sail.runsForProject(other.id)].filter(
      (r) => !automation || r.automation === automation,
    );
  return { ...h, s, engine, project, other, task, started, runs, checks: () => checks };
}

const engines: SailEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.stop();
});

const settle = async (engine: SailEngine) => {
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
    s.sail.setScope("board", null, "noop", { mode: "on" });
    s.sail.setScope("project", other.id, "noop", { mode: "off" });
    await settle(engine);
    expect(runs("noop").map((r) => r.projectId)).toEqual([project.id]);

    s.sail.setScope("project", other.id, "noop", { mode: "inherit" });
    await settle(engine);
    expect(runs("noop").map((r) => r.taskId)).toContain(b.id);
  });

  it("runs in a project switched on while the board is off, with that project's config", async () => {
    const { s, engine, task, runs } = setup();
    s.sail.setScope("board", null, "noop", { mode: "off", config: { label: "board" } });
    s.sail.setScope("project", task.projectId, "noop", { mode: "on", config: { label: "mine" } });
    await settle(engine);
    expect(runs("noop")).toHaveLength(1);
    expect(s.tasks.summary(task.id).labels).toEqual(["mine"]);
  });

  it("leaves a task on its way to another board alone, for whichever board has it afterwards", async () => {
    const { s, engine, project, task, runs } = setup();
    const stays = s.tasks.create({ projectId: project.id, title: "Stays", plan });
    s.sail.setScope("board", null, "noop", { mode: "on" });
    s.projects.lockTasksForMove("move", [task.id], "It is moving");
    await settle(engine);
    expect(runs("noop").map((r) => r.taskId)).toEqual([stays.id]);

    // Nothing was recorded, so it is still acted on when the move didn't happen.
    s.projects.lockTasksForMove("move", [task.id], null);
    await settle(engine);
    expect(runs("noop").map((r) => r.taskId)).toContain(task.id);
  });
});

describe("auto-pause", () => {
  it("leaves out a project the automation paused itself in, until it is resumed", async () => {
    const { s, engine, project, other, runs } = setup();
    s.tasks.create({ projectId: other.id, title: "Two", plan });
    s.sail.setScope("board", null, "noop", { mode: "on" });
    for (const n of [1, 2, 3]) {
      const run = s.sail.record({
        automation: "noop",
        candidate: { dedupeKey: `failed:${n}`, summary: "x", projectId: project.id },
        dryRun: false,
      })!;
      s.sail.start(run.id);
      s.sail.finish(run.id, { status: "failed", error: "boom" });
    }
    expect(s.sail.isAutoPaused("noop", project.id)).toBe(true);
    await settle(engine);
    const acted = () => runs("noop").filter((r) => r.status === "succeeded");
    expect(acted().map((r) => r.projectId)).toEqual([other.id]);

    s.sail.resumeAutoPause("noop", project.id);
    await settle(engine);
    expect(acted().map((r) => r.projectId)).toContain(project.id);
  });
});

describe("a pause that lifts itself", () => {
  const LOCKED = `Couldn't fetch origin: error: cannot lock ref 'refs/remotes/origin/x': is at ${"a".repeat(40)} but expected ${"b".repeat(40)}`;
  const MINUTE = 60_000;
  beforeEach(() => void vi.useFakeTimers({ now: Date.UTC(2026, 0, 5, 10) }));
  afterEach(() => void vi.useRealTimers());

  function paused(errors: string[] = [LOCKED, LOCKED, LOCKED]) {
    const ctx = setup();
    const { s, project, runs } = ctx;
    let n = 0;
    const fail = (error: string) => {
      const run = s.sail.record({
        automation: "noop",
        candidate: { dedupeKey: `failed:${++n}`, summary: "x", projectId: project.id },
        dryRun: false,
      })!;
      s.sail.start(run.id);
      return s.sail.finish(run.id, { status: "failed", error });
    };
    s.sail.setScope("board", null, "noop", { mode: "on" });
    for (const error of errors) fail(error);
    return {
      ...ctx,
      fail,
      acted: () => runs("noop").filter((r) => r.status === "succeeded"),
      isPaused: () => s.sail.isAutoPaused("noop", project.id),
      resumeAt: () => s.sail.autoPausesIn(project.id)[0]?.resumeAt ?? null,
      inbox: () => s.notifications.list().items.filter((i) => i.title === "No-op paused in Alpha"),
    };
  }

  it("goes on after 30 minutes when only passing errors made it, on time", async () => {
    const { engine, acted, isPaused, resumeAt, inbox } = paused();
    expect(resumeAt()).toBe(new Date(Date.now() + 30 * MINUTE).toISOString());
    expect(inbox()[0]!.body).toContain("It resumes there by itself after 30 minutes");
    engine.start();
    await vi.advanceTimersByTimeAsync(30 * MINUTE - 1000);
    expect(isPaused()).toBe(true);
    expect(acted()).toEqual([]);
    // The tick is much later: this pass is the one the pause asked for.
    await vi.advanceTimersByTimeAsync(2000);
    expect(isPaused()).toBe(false);
    expect(acted()).toHaveLength(1);
    expect(inbox().every((i) => i.readAt !== null)).toBe(true);
  });

  it("goes on at the first pass after a restart when it came due meanwhile", async () => {
    const { engine, acted, isPaused } = paused();
    vi.setSystemTime(Date.now() + 45 * MINUTE);
    engine.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(isPaused()).toBe(false);
    expect(acted()).toHaveLength(1);
  });

  it("waits for the user when one failure was a lasting one", async () => {
    const { engine, isPaused, resumeAt, inbox } = paused([LOCKED, "No reviewer is set up", LOCKED]);
    expect(resumeAt()).toBeNull();
    expect(inbox()[0]!.body).toContain("It stays paused there until you resume it in Settings → Sail → Automations.");
    engine.start();
    await vi.advanceTimersByTimeAsync(120 * MINUTE);
    expect(isPaused()).toBe(true);
  });

  it("waits for the user after all when a run still going fails for a lasting reason", () => {
    const { s, project, fail, resumeAt, inbox } = paused();
    const due = resumeAt();
    vi.setSystemTime(Date.now() + MINUTE);
    fail(LOCKED);
    expect(resumeAt()).toBe(due);
    expect(inbox()).toHaveLength(1);
    fail("No reviewer is set up");
    expect(s.sail.autoPausesIn(project.id)).toMatchObject([
      { resumeAt: null, reason: "Failed 5 times in a row. The last: No reviewer is set up" },
    ]);
    expect(inbox().filter((i) => i.readAt === null)).toHaveLength(1);
    expect(s.sail.liftDuePauses(new Date(Date.now() + 60 * MINUTE))).toBeNull();
    expect(s.sail.isAutoPaused("noop", project.id)).toBe(true);
  });

  it("waits for the user after all when a success came before that lasting failure", () => {
    const { s, project, fail, resumeAt, inbox } = paused();
    vi.setSystemTime(Date.now() + MINUTE);
    const ok = s.sail.record({
      automation: "noop",
      candidate: { dedupeKey: "ok", summary: "x", projectId: project.id },
      dryRun: false,
    })!;
    s.sail.start(ok.id);
    s.sail.finish(ok.id, {});
    const due = resumeAt();
    // Neither says anything against lifting it: one passes, the other wasn't the automation's fault.
    fail(LOCKED);
    fail("The board restarted while this run was going");
    expect(resumeAt()).toBe(due);
    fail("No reviewer is set up");
    expect(s.sail.autoPausesIn(project.id)).toMatchObject([
      { resumeAt: null, reason: expect.stringContaining("The error: No reviewer is set up") },
    ]);
    const unread = inbox().filter((i) => i.readAt === null);
    expect(unread).toHaveLength(1);
    expect(unread[0]!.body).toContain("It stays paused there until you resume it");
    s.sail.liftDuePauses(new Date(Date.now() + 60 * MINUTE));
    expect(s.sail.isAutoPaused("noop", project.id)).toBe(true);
  });

  it("pauses again after three more failures while an outage lasts", async () => {
    const { engine, fail, isPaused, resumeAt } = paused();
    engine.start();
    await vi.advanceTimersByTimeAsync(30 * MINUTE + 1000);
    expect(isPaused()).toBe(false);
    fail(LOCKED);
    fail(LOCKED);
    expect(isPaused()).toBe(false);
    fail(LOCKED);
    expect(isPaused()).toBe(true);
    expect(resumeAt()).toBe(new Date(Date.now() + 30 * MINUTE).toISOString());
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
    s.sail.setScope("epic", epic.id, "noop", { mode: "on" }, epic.projectId);
    await settle(engine);
    expect(ran()).toEqual([child.id]);
    expect(ran()).not.toContain(task.id);
  });

  it("lets an epic switch an automation off for its tasks while the project is on", async () => {
    const { s, engine, epic, child, task, ran } = withEpic();
    s.sail.setScope("project", epic.projectId, "noop", { mode: "on" });
    s.sail.setScope("epic", epic.id, "noop", { mode: "off" }, epic.projectId);
    await settle(engine);
    expect(ran()).toContain(task.id);
    expect(ran()).not.toContain(child.id);
  });

  it("uses the epic's config over the project's for its tasks, and the project's for the rest", async () => {
    const { s, engine, epic, child, task } = withEpic();
    s.sail.setScope("project", epic.projectId, "noop", { mode: "on", config: { label: "project" } });
    s.sail.setScope("epic", epic.id, "noop", { config: { label: "epic" } }, epic.projectId);
    await settle(engine);
    expect(s.tasks.summary(child.id).labels).toEqual(["epic"]);
    expect(s.tasks.summary(task.id).labels).toEqual(["project"]);
  });

  it("stops counting an epic once it is archived, and counts it again when unarchived", () => {
    const { s, epic, child } = withEpic();
    const noop = s.sail.automations().find((a) => a.key === "noop")!;
    s.sail.setScope("project", epic.projectId, "noop", { mode: "on", config: { label: "project" } });
    s.sail.setScope("epic", epic.id, "noop", { mode: "off", config: { label: "epic" } }, epic.projectId);
    const resolve = () => s.sail.resolve(noop, epic.projectId, epic.id);
    expect(resolve()).toEqual({
      enabled: false,
      preview: false,
      source: "epic",
      config: { label: "epic" },
      configSource: { label: "epic" },
    });

    // An epic can only be archived once its tasks are finished; the finished task then follows the project.
    s.tasks.move(child.id, { status: "done" }, "agent");
    s.tasks.update(epic.id, { archived: true }, "user");
    expect(resolve()).toEqual({
      enabled: true,
      preview: false,
      source: "project",
      config: { label: "project" },
      configSource: { label: "project" },
    });
    expect(s.sail.projectsWithEpicOn(noop).size).toBe(0);

    s.tasks.update(epic.id, { archived: false }, "user");
    expect(resolve()).toEqual({
      enabled: false,
      preview: false,
      source: "epic",
      config: { label: "epic" },
      configSource: { label: "epic" },
    });
  });

  it("doesn't look at a project for an archived epic that is on, in a real pass", async () => {
    const { s, engine, epic, child, task, checks } = withEpic();
    s.sail.setScope("epic", epic.id, "noop", { mode: "on" }, epic.projectId);
    s.tasks.move(child.id, { status: "done" }, "agent");
    s.tasks.update(epic.id, { archived: true }, "user");
    await settle(engine);
    expect(checks()).toBe(0);
    expect(s.tasks.summary(task.id).labels).toEqual([]);
  });

  it("never lets an epic switch on an automation that has no task, like Recurring tasks", async () => {
    const { s, engine, epic, runs } = withEpic();
    s.sail.setScope("epic", epic.id, "project_wide", { mode: "on" }, epic.projectId);
    await settle(engine);
    expect(runs("project_wide")).toEqual([]);

    // The project's own switch still works, and an epic's Off doesn't hold it back.
    s.sail.setScope("epic", epic.id, "project_wide", { mode: "off" }, epic.projectId);
    s.sail.setScope("project", epic.projectId, "project_wide", { mode: "on" });
    await settle(engine);
    expect(runs("project_wide")).toMatchObject([{ projectId: epic.projectId, taskId: null, status: "succeeded" }]);
  });

  it("ignores an epic from another project", () => {
    const { s, epic, other } = withEpic();
    const noop = s.sail.automations().find((a) => a.key === "noop")!;
    s.sail.setScope("epic", epic.id, "noop", { mode: "on" }, epic.projectId);
    expect(s.sail.resolve(noop, other.id, epic.id).enabled).toBe(false);
  });

  it("files a run under its epic until it ends, so the epic's button can spin", async () => {
    const { s, engine, epic, child, started } = withEpic();
    s.sail.setScope("epic", epic.id, AGENT, { mode: "on" }, epic.projectId);
    await engine.pass();
    expect(s.sail.status().active).toMatchObject([{ taskId: child.id, epicId: epic.id }]);
    started[0]!.resolve({});
    await engine.idle();
    expect(s.sail.status().active).toEqual([]);
  });
});

describe("candidates", () => {
  it("files a task's run under the task's project, so that project's Off switch holds", async () => {
    const { s, engine, task, other, runs } = setup();
    const b = s.tasks.create({ projectId: other.id, title: "Two", plan });
    s.sail.setScope("board", null, "stray", { mode: "on" });
    s.sail.setScope("project", task.projectId, "stray", { mode: "off" });
    await settle(engine);
    expect(runs("stray").map((r) => [r.taskId, r.projectId])).toEqual([[b.id, other.id]]);
  });
});

describe("runs", () => {
  it("records a run, acts, logs it under the sail actor and dedupes the next pass", async () => {
    const { s, engine, task, runs, events } = setup();
    s.sail.setScope("project", task.projectId, "noop", { mode: "on" });
    await settle(engine);
    const [run] = runs("noop");
    expect(run).toMatchObject({ status: "succeeded", taskId: task.id, dedupeKey: `noop:${task.id}`, dryRun: false });
    expect(s.tasks.summary(task.id).labels).toEqual(["touched"]);
    const activity = s.tasks.detail(task.id).events.filter((e) => e.type === "sail_run");
    expect(activity.map((e) => [e.actor, e.payload.status])).toEqual([
      ["sail", "running"],
      ["sail", "succeeded"],
    ]);
    expect(events.some((e) => e.type === "sail.changed")).toBe(true);

    await settle(engine);
    expect(runs("noop")).toHaveLength(1);
  });

  it("in Preview records what it would do and nothing else, then runs for real once it is on", async () => {
    const { s, engine, task, runs } = setup();
    s.sail.setScope("project", task.projectId, "noop", { mode: "preview" });
    await settle(engine);
    await settle(engine);
    expect(runs("noop")).toMatchObject([{ status: "skipped", dryRun: true, summary: `Would touch #${task.number}` }]);
    expect(s.tasks.summary(task.id).labels).toEqual([]);

    s.sail.setScope("project", task.projectId, "noop", { mode: "on" });
    await settle(engine);
    expect(
      runs("noop")
        .map((r) => r.status)
        .sort(),
    ).toEqual(["skipped", "succeeded"]);
  });

  it("starts nothing while paused, and lets a run already going finish", async () => {
    const { s, engine, task, runs, started } = setup();
    s.sail.setScope("project", task.projectId, AGENT, { mode: "on" });
    await engine.pass();
    expect(runs(AGENT)).toMatchObject([{ status: "running" }]);

    expect(s.sail.setPaused(true)).toMatchObject({ paused: true, active: [{ status: "running" }] });
    s.tasks.create({ projectId: task.projectId, title: "Two", plan });
    s.sail.setScope("project", task.projectId, "noop", { mode: "on" });
    await engine.pass();
    started[0]!.resolve({ runner: "fake", costUsd: 0.5 });
    await engine.idle();
    expect(runs(AGENT)).toMatchObject([{ status: "succeeded", runner: "fake", costUsd: 0.5 }]);
    expect(runs("noop")).toEqual([]);

    s.sail.setPaused(false);
    await engine.pass();
    expect(runs("noop")).toHaveLength(2);
    started[1]!.resolve({});
    await engine.idle();
  });
});

describe("preview", () => {
  it("records what one automation would do while another in the same project runs for real", async () => {
    const { s, engine, task, runs, started } = setup();
    s.sail.setScope("board", null, "noop", { mode: "preview" });
    s.sail.setScope("board", null, AGENT, { mode: "on" });
    // The agent's run waits on the runner, so the pass is awaited, not the engine's idle.
    await engine.pass();
    expect(runs("noop")).toMatchObject([{ status: "skipped", dryRun: true, summary: `Would touch #${task.number}` }]);
    expect(s.tasks.summary(task.id).labels).toEqual([]);
    expect(runs(AGENT)).toMatchObject([{ dryRun: false }]);
    expect(started).toHaveLength(1);
    started[0]!.resolve({});
    await engine.idle();
  });

  it("previews per scope: a project in Preview under a board that is on, and an epic in Preview in a live project", async () => {
    const { s, engine, project, other, task, runs } = setup();
    const b = s.tasks.create({ projectId: other.id, title: "Two", plan });
    const child = s.tasks.create({ projectId: project.id, title: "In the epic", plan });
    const epic = s.tasks.createEpic({ projectId: project.id, title: "Epic" }, [child.id], "agent");
    s.sail.setScope("board", null, "noop", { mode: "on" });
    s.sail.setScope("project", other.id, "noop", { mode: "preview" });
    s.sail.setScope("epic", epic.id, "noop", { mode: "preview" }, project.id);
    await settle(engine);
    const byTask = new Map(runs("noop").map((r) => [r.taskId, r.dryRun]));
    expect(byTask.get(task.id)).toBe(false);
    expect(byTask.get(b.id)).toBe(true);
    expect(byTask.get(child.id)).toBe(true);
  });

  it("hands a check that only previews a dry run, and one with a live scope a real one", async () => {
    const { s, engine, project, other } = setup();
    const seen: { dryRun: boolean; projects: [string, boolean][] }[] = [];
    const spy = s.sail.automations().find((a) => a.key === "project_wide")!;
    const check = spy.check.bind(spy);
    spy.check = (ctx) => {
      seen.push({ dryRun: ctx.dryRun, projects: ctx.projects.map((p) => [p.project.id, p.dryRun]) });
      return check(ctx);
    };
    s.sail.setScope("board", null, "project_wide", { mode: "preview" });
    await settle(engine);
    expect(seen.at(-1)).toEqual({
      dryRun: true,
      projects: [
        [project.id, true],
        [other.id, true],
      ],
    });
    s.sail.setScope("project", other.id, "project_wide", { mode: "on" });
    await settle(engine);
    expect(seen.at(-1)).toEqual({
      dryRun: false,
      projects: [
        [project.id, true],
        [other.id, false],
      ],
    });
  });

  it("counts each automation's would-be runs over the last week in the overview", async () => {
    const { s, engine } = setup();
    s.sail.setScope("board", null, "noop", { mode: "preview" });
    await settle(engine);
    expect(s.sail.overview().previewRuns).toEqual([{ automation: "noop", count: 1 }]);
  });
});

describe("limits", () => {
  it("runs five agents at once until the user chooses another number", async () => {
    const { s, engine, task, runs } = setup();
    for (let n = 2; n <= 6; n++) s.tasks.create({ projectId: task.projectId, title: `Task ${n}`, plan });
    s.sail.setScope("board", null, AGENT, { mode: "on" });
    await engine.pass();
    expect(runs(AGENT)).toHaveLength(5);
  });

  it("keeps a stored number, one stored along with another setting too", () => {
    const { s, db } = setup();
    expect(s.sail.engine().maxConcurrent).toBe(5);
    // As a server from before five stored them all when its user changed only the time limit.
    createRepos(db).settings.set(SAIL_ENGINE_KEY, { maxConcurrent: 1, agentDefaults: { timeoutMinutes: 30 } });
    expect(s.sail.engine().maxConcurrent).toBe(1);
    s.sail.updateEngine({ agentDefaults: { timeoutMinutes: 45 } });
    expect(s.sail.engine().maxConcurrent).toBe(1);
  });

  it("holds the next agent at the limit and picks it up once one finishes", async () => {
    const { s, engine, task, runs, started } = setup();
    s.sail.updateEngine({ maxConcurrent: 1 });
    s.tasks.create({ projectId: task.projectId, title: "Two", plan });
    s.sail.setScope("board", null, AGENT, { mode: "on" });
    await engine.pass();
    expect(runs(AGENT)).toHaveLength(1);
    expect(s.sail.status().active).toHaveLength(1);

    started[0]!.resolve({});
    await engine.idle();
    await engine.pass();
    expect(
      runs(AGENT)
        .map((r) => r.status)
        .sort(),
    ).toEqual(["running", "succeeded"]);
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
    s.sail.setScope("board", null, AGENT, { mode: "on" });
    await engine.pass();
    started[0]!.resolve({});
    await engine.idle();
    expect(runs(AGENT)).toMatchObject([{ status: "succeeded", error: null }]);
  });

  it("tells whoever is listening that a run ended, finished or failed, with its session", async () => {
    const ended: Array<[string, string | null]> = [];
    const { s, engine, task, runs, started } = setup({ runEnded: (run) => ended.push([run.status, run.sessionId]) });
    s.sail.setScope("board", null, AGENT, { mode: "on" });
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
    expect(runs(AGENT)).toHaveLength(2);
  });

  it("fails a run whose action throws, flags the task, and clears the flag when the task moves", async () => {
    const { s, engine, task, runs, started } = setup();
    s.sail.setScope("board", null, AGENT, { mode: "on" });
    await engine.pass();
    // What the runner recorded before failing stays on the run.
    started[0]!.update({ runner: "headless", sessionId: "s-1", worktreePath: "/wt/1" });
    expect(runs(AGENT)).toMatchObject([{ status: "running", sessionId: "s-1" }]);
    started[0]!.reject(new Error("no runner today"));
    await engine.idle();
    expect(runs(AGENT)).toMatchObject([
      { status: "failed", error: "no runner today", needsAttention: true, runner: "headless", worktreePath: "/wt/1" },
    ]);
    expect(s.tasks.summary(task.id).attention).toContainEqual(
      expect.objectContaining({
        kind: "sail",
        severity: "warning",
        message: "no runner today",
      }),
    );

    // Not retried: the dedupe key already has a run.
    await settle(engine);
    expect(runs(AGENT)).toHaveLength(1);

    s.tasks.move(task.id, { status: "in_progress" }, "user");
    expect(s.tasks.summary(task.id).attention.map((a) => a.kind)).not.toContain("sail");
  });

  it("skips a run the machine can't take yet, flagging nothing, and starts it again on a later pass", async () => {
    const { s, engine, task, runs, started } = setup();
    s.sail.setScope("board", null, AGENT, { mode: "on" });
    await engine.pass();
    started[0]!.reject(new MachineWaitError("another of Sail's runs is working in /work/alpha"));
    await engine.idle();
    expect(runs(AGENT)).toMatchObject([
      { status: "skipped", summary: "Waits: another of Sail's runs is working in /work/alpha", needsAttention: false },
    ]);
    expect(s.tasks.summary(task.id).attention.map((a) => a.kind)).not.toContain("sail");
    // The key was given up: the next pass starts it again.
    await engine.pass();
    expect(started).toHaveLength(2);
  });

  it("lists a failed run in the overview's Needs you until it is dismissed, with today's runs and the last run", async () => {
    const { s, engine, task, started } = setup();
    s.sail.setScope("board", null, AGENT, { mode: "on" });
    await engine.pass();
    started[0]!.reject(new Error("no runner today"));
    await engine.idle();
    const overview = s.sail.overview();
    expect(overview.needsYou).toMatchObject([
      {
        kind: "failed_run",
        title: "Agent",
        task: `#${s.tasks.summary(task.id).number} One`,
        run: { error: "no runner today" },
      },
    ]);
    expect(overview.today.agentRuns).toBe(1);
    expect(overview.lastRuns).toMatchObject([{ automation: AGENT, status: "failed" }]);
    // Every automation is listed under the user's own group unless it names one.
    expect(overview.automations.map((a) => a.group)).toEqual(["yours", "yours", "yours", "yours"]);

    s.sail.dismiss(overview.needsYou[0]!.kind === "failed_run" ? overview.needsYou[0]!.run.id : "", "user");
    expect(s.sail.overview().needsYou).toEqual([]);
  });

  describe("Needs you", () => {
    beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
    afterEach(() => void vi.useRealTimers());
    const tick = () => vi.setSystemTime(Date.now() + 1000);

    it("lists the failure that still flags a task, not a newer one a later success cleared", () => {
      const { s, task } = setup();
      const run = (automation: string, key: string, result: Parameters<typeof s.sail.finish>[1]) => {
        tick();
        const recorded = s.sail.record({
          automation,
          candidate: { dedupeKey: key, summary: key, taskId: task.id },
          dryRun: false,
        })!;
        s.sail.start(recorded.id);
        tick();
        return s.sail.finish(recorded.id, result);
      };
      const standing = run("noop", "noop:1", { status: "failed", error: "noop broke", needsAttention: true });
      run(AGENT, `${AGENT}:1`, { status: "failed", error: "agent broke", needsAttention: true });
      run(AGENT, `${AGENT}:2`, {});
      expect(s.sail.overview().needsYou).toMatchObject([{ kind: "failed_run", run: { id: standing.id } }]);
    });

    it("lists proposed automations before automations missing setup", () => {
      const { s } = setup();
      s.customAutomations.propose(
        {
          automation: {
            name: "Proposed",
            trigger: { kind: "status_change", to: "review" },
            action: { kind: "agent", prompt: "Summarise it." },
          },
        },
        { inputs: {}, slots: {} },
        { by: { kind: "client", id: null, name: "claude-code" } },
      );
      s.customAutomations.create({
        name: "Triage",
        trigger: { kind: "status_change", to: "review" },
        action: { kind: "agent", prompt: "Triage it.", slots: [{ name: "tracker", label: "Tracker search" }] },
      });
      expect(s.sail.overview().needsYou).toMatchObject([
        { kind: "automation_request", name: "Proposed", change: false, createdBy: "claude-code" },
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
      s.sail.setScope("board", null, AGENT, { mode: "on" });
      await engine.pass();
      started[0]!.reject(new Error("no runner today"));
      await engine.idle();
      const kinds = () => s.tasks.summary(task.id).attention.map((a) => a.kind);
      expect(kinds()).toContain("sail");

      s.tasks.move(task.id, { status: "in_progress" }, "user");
      expect(kinds()).not.toContain("sail");
    });

    it("clears the flag when the task is closed in the same millisecond the run failed", async () => {
      const { s, engine, task, started } = setup();
      s.sail.setScope("board", null, AGENT, { mode: "on" });
      await engine.pass();
      started[0]!.reject(new Error("no runner today"));
      await engine.idle();

      s.tasks.close(task.id, { resolution: "wont_do" }, "user");
      expect(s.tasks.summary(task.id).attention.map((a) => a.kind)).not.toContain("sail");
    });

    it("only steps a status change past a flag that still stands, not a dismissed one", async () => {
      const { s, project } = setup();
      const flagged = (title: string) => {
        const task = s.tasks.create({ projectId: project.id, title, plan });
        const run = s.sail.record({
          automation: AGENT,
          candidate: { dedupeKey: `k:${task.id}`, summary: "start it", taskId: task.id, projectId: project.id },
          dryRun: false,
        })!;
        s.sail.start(run.id);
        s.sail.finish(run.id, { status: "failed", error: "boom", needsAttention: true });
        return { task, run };
      };
      const kept = flagged("Kept").task;
      const dismissed = flagged("Dismissed");
      s.sail.dismiss(dismissed.run.id, "user");

      const at = new Date().toISOString();
      for (const task of [kept, dismissed.task]) s.tasks.move(task.id, { status: "in_progress" }, "user");
      expect(s.tasks.summary(kept.id).statusChangedAt > at).toBe(true);
      expect(s.tasks.summary(dismissed.task.id).statusChangedAt).toBe(at);
    });

    it("keeps a flag raised in the same millisecond as the task's last status change", async () => {
      const { s, engine, task, started } = setup();
      s.tasks.move(task.id, { status: "in_progress" }, "user");
      s.tasks.move(task.id, { status: "planned" }, "user");
      s.sail.setScope("board", null, AGENT, { mode: "on" });
      await engine.pass();
      started[0]!.reject(new Error("no runner today"));
      await engine.idle();
      expect(s.tasks.summary(task.id).attention.map((a) => a.kind)).toContain("sail");
    });
  });

  it("keeps a flag its runner raised while the run went on, however the action ends", () => {
    const { s, task } = setup();
    const run = s.sail.record({
      automation: AGENT,
      candidate: { dedupeKey: "agent:guard", summary: "start it", taskId: task.id, projectId: task.projectId },
      dryRun: false,
    })!;
    s.sail.start(run.id);
    // A replaced push guard (runner.ts guardReplaced).
    s.sail.update(run.id, { needsAttention: true });
    expect(s.sail.finish(run.id, { summary: "Started", needsAttention: false }).needsAttention).toBe(true);
  });

  it("records the folder a run starts in on a machine: its project's, found through its task when the run names no project", () => {
    // Only a machine's projects have folders; Cortex's runs name none.
    const s = createTestHarness({ role: "runner" }).services;
    const project = s.projects.create({ title: "Alpha", workspaceRoot: "/work/alpha" });
    const task = s.tasks.create({ projectId: project.id, title: "One", plan });
    const recordAndStart = (dedupeKey: string, projectId: string | undefined, taskId: string | undefined) => {
      const run = s.sail.record({
        automation: AGENT,
        candidate: { dedupeKey, summary: "start it", taskId, projectId },
        dryRun: false,
      })!;
      expect(run.checkoutPath ?? null).toBeNull();
      return s.sail.start(run.id);
    };
    expect(recordAndStart("agent:a", task.projectId, task.id).checkoutPath).toBe("/work/alpha");
    expect(recordAndStart("agent:b", undefined, task.id).checkoutPath).toBe("/work/alpha");
    expect(s.sail.runsForTask(task.id).map((r) => r.checkoutPath)).toEqual(["/work/alpha", "/work/alpha"]);
    // A project with no folder (a General task, a task-less run) has none to name.
    const general = s.projects.create({ title: "Notes" });
    expect(recordAndStart("agent:c", general.id, undefined).checkoutPath).toBeNull();
    expect(recordAndStart("agent:d", undefined, undefined).checkoutPath).toBeNull();
  });

  it("records no folder for a run on Cortex, whose projects have none", () => {
    const { s, task } = setup();
    const run = s.sail.record({
      automation: AGENT,
      candidate: { dedupeKey: "agent:a", summary: "start it", taskId: task.id, projectId: task.projectId },
      dryRun: false,
    })!;
    expect(s.sail.start(run.id).checkoutPath ?? null).toBeNull();
  });

  it("clears the flag when a later run of the same automation succeeds, not another automation's", async () => {
    const { s, engine, task, started } = setup();
    s.sail.setScope("board", null, AGENT, { mode: "on" });
    await engine.pass();
    started[0]!.reject(new Error("boom"));
    await engine.idle();
    const kinds = () => s.tasks.summary(task.id).attention.map((a) => a.kind);
    expect(kinds()).toContain("sail");

    s.sail.setScope("board", null, "noop", { mode: "on" });
    await settle(engine);
    expect(kinds()).toContain("sail");

    const again = s.sail.record({
      automation: AGENT,
      candidate: { dedupeKey: "agent:again", summary: "start it", taskId: task.id, projectId: task.projectId },
      dryRun: false,
    })!;
    s.sail.start(again.id);
    // Later means a later stamp than the failure's.
    nextMillisecond();
    s.sail.finish(again.id, {});
    expect(kinds()).not.toContain("sail");
  });

  describe("runs a restart left going", () => {
    const strand = (
      s: ReturnType<typeof setup>["s"],
      task: { id: string; projectId: string },
      dedupeKey: string,
      automation = "review_prs",
    ) => {
      const run = s.sail.record({
        automation,
        candidate: { dedupeKey, summary: "start it", taskId: task.id, projectId: task.projectId },
        dryRun: false,
      })!;
      s.sail.start(run.id);
      return run;
    };

    it("are failed and retried once: key retired, no flag, the work free for the engine", () => {
      const { s, task } = setup();
      const run = strand(s, task, "k");
      expect(s.sail.recover().ended).toBe(1);
      expect(s.sail.runsForTask(task.id)).toMatchObject([
        {
          status: "failed",
          dedupeKey: `retried:${run.id}:k`,
          needsAttention: false,
          error: "The board restarted while this run was going",
        },
      ]);
      expect(s.tasks.summary(task.id).attention.map((a) => a.kind)).not.toContain("sail");
      expect(
        s.tasks.detail(task.id).events.find((e) => e.type === "sail_run" && e.payload.status === "retried"),
      ).toMatchObject({ actor: "sail", payload: { reason: "restart" } });
      expect(s.sail.status().active).toEqual([]);
      expect(s.sail.recover().ended).toBe(0);
      // The key is free again, so the engine acts on the work once more.
      expect(strand(s, task, "k").dedupeKey).toBe("k");
    });

    it("are flagged when a restart already cut the same work short", () => {
      const { s, task } = setup();
      strand(s, task, "k");
      s.sail.recover();
      const again = strand(s, task, "k");
      expect(s.sail.recover().ended).toBe(1);
      expect(s.sail.runsForTask(task.id)[0]).toMatchObject({
        id: again.id,
        status: "failed",
        dedupeKey: "k",
        needsAttention: true,
      });
      expect(s.tasks.summary(task.id).attention.map((a) => a.kind)).toContain("sail");
      // Other work on the task is not capped by it.
      strand(s, task, "other");
      s.sail.recover();
      expect(s.sail.runsForTask(task.id)[0]).toMatchObject({ needsAttention: false });
    });

    it("are flagged, not retried, once a later run of the automation has made them history", () => {
      const { s, task } = setup();
      const old = strand(s, task, "old");
      const newer = strand(s, task, "newer");
      s.sail.finish(newer.id, {});
      s.sail.recover();
      expect(s.sail.runsForTask(task.id).find((r) => r.id === old.id)).toMatchObject({
        dedupeKey: "old",
        needsAttention: true,
      });
    });

    it("are all retried when several were stranded together", () => {
      const { s, task } = setup();
      const a = strand(s, task, "a");
      const b = strand(s, task, "b");
      expect(s.sail.recover().ended).toBe(2);
      expect(s.sail.runsForTask(task.id)).toMatchObject([
        { dedupeKey: `retried:${b.id}:b`, needsAttention: false },
        { dedupeKey: `retried:${a.id}:a`, needsAttention: false },
      ]);
    });

    it("are flagged, not retried, unless they redo their work safely (an agent launch may have started)", () => {
      const { s, task } = setup();
      strand(s, task, "start:t", "start_planned");
      s.sail.recover();
      expect(s.sail.runsForTask(task.id)[0]).toMatchObject({ dedupeKey: "start:t", needsAttention: true });
    });
  });

  it("acts again on a failed run once it is retried, clearing its flag", async () => {
    const { s, engine, task, started } = setup();
    s.sail.setScope("board", null, AGENT, { mode: "on" });
    await engine.pass();
    expect(started).toHaveLength(1);
    // Failed and flagged, and its key keeps the engine away.
    started[0]!.reject(new Error("the board restarted"));
    await engine.idle();
    await engine.pass();
    expect(started).toHaveLength(1);
    const failed = s.sail.runsForTask(task.id)[0]!;
    expect(s.tasks.summary(task.id).attention.map((a) => a.kind)).toContain("sail");

    const retried = s.sail.retry(failed.id, "orchestrator");
    expect(retried).toMatchObject({ dedupeKey: `retried:${failed.id}:${AGENT}:${task.id}`, needsAttention: false });
    expect(s.tasks.summary(task.id).attention.map((a) => a.kind)).not.toContain("sail");
    expect(
      s.tasks.detail(task.id).events.find((e) => e.type === "sail_run" && e.payload.status === "retried"),
    ).toMatchObject({ actor: "orchestrator" });
    await engine.pass();
    expect(started).toHaveLength(2);
    expect(started[1]!.run.dedupeKey).toBe(`${AGENT}:${task.id}`);

    expect(() => s.sail.retry(failed.id, "user")).toThrow("already been retried");
    expect(() => s.sail.retry(started[1]!.run.id, "user")).toThrow("still going");
    started[1]!.resolve({});
    await engine.idle();
    expect(() => s.sail.retry(started[1]!.run.id, "user")).toThrow("succeeded");
  });

  describe("dismissing a flag", () => {
    it("lifts the flag but keeps the run as it was, so the engine doesn't act on it again", async () => {
      const { s, engine, task, runs, started } = setup();
      s.sail.setScope("board", null, AGENT, { mode: "on" });
      await engine.pass();
      started[0]!.reject(new Error("no runner today"));
      await engine.idle();
      const failed = runs(AGENT)[0]!;
      const kinds = () => s.tasks.summary(task.id).attention.map((a) => a.kind);
      expect(kinds()).toContain("sail");

      const dismissed = s.sail.dismiss(failed.id, "user");
      expect(dismissed).toMatchObject({ status: "failed", needsAttention: true, dedupeKey: failed.dedupeKey });
      expect(dismissed.dismissedAt).not.toBeNull();
      expect(kinds()).not.toContain("sail");
      expect(
        s.tasks.detail(task.id).events.find((e) => e.type === "sail_run" && e.payload.status === "dismissed"),
      ).toMatchObject({ actor: "user" });

      // Not a retry: the dedupe key still has its run.
      await settle(engine);
      expect(started).toHaveLength(1);
      expect(runs(AGENT)).toHaveLength(1);
    });

    it("lets a later flagged run raise the flag again", async () => {
      const { s, engine, task, started } = setup();
      s.sail.setScope("board", null, AGENT, { mode: "on" });
      await engine.pass();
      started[0]!.reject(new Error("boom"));
      await engine.idle();
      s.sail.dismiss(s.sail.runsForTask(task.id)[0]!.id, "user");
      const kinds = () => s.tasks.summary(task.id).attention.map((a) => a.kind);
      expect(kinds()).not.toContain("sail");

      const again = s.sail.record({
        automation: AGENT,
        candidate: { dedupeKey: "agent:again", summary: "start it", taskId: task.id, projectId: task.projectId },
        dryRun: false,
      })!;
      s.sail.start(again.id);
      s.sail.finish(again.id, { status: "failed", error: "again", needsAttention: true });
      expect(s.tasks.summary(task.id).attention).toContainEqual(
        expect.objectContaining({
          kind: "sail",
          severity: "warning",
          message: "again",
        }),
      );
    });

    it("lifts every flagged run of the task, so an older one doesn't take the dismissed one's place", () => {
      const { s, task } = setup();
      const flagged = (key: string, error: string) => {
        const run = s.sail.record({
          automation: AGENT,
          candidate: { dedupeKey: key, summary: "start it", taskId: task.id, projectId: task.projectId },
          dryRun: false,
        })!;
        s.sail.start(run.id);
        return s.sail.finish(run.id, { status: "failed", error, needsAttention: true });
      };
      flagged("older", "first");
      const latest = flagged("newer", "second");
      // Which message wins is a tie when both runs land in one millisecond; only that the flag stands matters here.
      expect(s.tasks.summary(task.id).attention.map((r) => r.kind)).toContain("sail");

      s.sail.dismiss(latest.id, "user");
      expect(s.tasks.summary(task.id).attention.map((a) => a.kind)).not.toContain("sail");
    });

    it("refuses a run that isn't flagged or whose flag no longer stands, and dismissing twice changes nothing", async () => {
      const { s, engine, task, started } = setup();
      s.sail.setScope("board", null, AGENT, { mode: "on" });
      await engine.pass();
      const running = started[0]!.run;
      expect(() => s.sail.dismiss(running.id, "user")).toThrow("isn't flagged");
      started[0]!.reject(new Error("boom"));
      await engine.idle();
      const failed = s.sail.runsForTask(task.id)[0]!;
      const dismissed = s.sail.dismiss(failed.id, "user");
      expect(s.sail.dismiss(failed.id, "user")).toEqual(dismissed);
      expect(() => s.sail.dismiss("nope", "user")).toThrow("not found");

      const moved = s.tasks.create({ projectId: task.projectId, title: "Moved", plan });
      const stale = s.sail.record({
        automation: AGENT,
        candidate: { dedupeKey: "stale", summary: "start it", taskId: moved.id, projectId: moved.projectId },
        dryRun: false,
      })!;
      s.sail.start(stale.id);
      s.sail.finish(stale.id, { status: "failed", error: "boom", needsAttention: true });
      s.tasks.move(moved.id, { status: "in_progress" }, "user");
      expect(() => s.sail.dismiss(stale.id, "user")).toThrow("no longer stands");
    });
  });
});

describe("events", () => {
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("passes after board changes, but not after changes it made itself or that are only shown", async () => {
    const { s, bus, engine, task, checks } = setup();
    s.sail.setScope("board", null, "noop", { mode: "on" });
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

    // A machine was heard from, which the pages show and nothing here goes by; then one that has room again.
    bus.publish({ type: "fleet.changed", onlyShown: true });
    await wait(40);
    expect(checks()).toBe(2);
    bus.publish({ type: "fleet.changed" });
    await wait(40);
    await engine.idle();
    expect(checks()).toBe(3);
  });
});

describe("a pass over a board that takes long", () => {
  /** Two automations, the first of which keeps the thread for a while; `meanwhile` is who waits for an answer. */
  function setupLong(meanwhile: (h: ReturnType<typeof createTestHarness>) => void) {
    const checked: string[] = [];
    const at = (key: string, check: () => void) =>
      defineAutomation({
        key,
        title: key,
        description: "Looks.",
        needsAgent: false,
        schema: z.object({}),
        fields: [],
        defaults: {},
        check: () => {
          checked.push(key);
          check();
          return [];
        },
        act: () => ({}),
      });
    const long = at("long", () => {
      setImmediate(() => meanwhile(h));
      const until = performance.now() + 25;
      while (performance.now() < until);
    });
    const automations = [long, at("next", () => {})];
    const h = createTestHarness({ integrations: { automations } });
    const engine = createSailEngine({ services: () => h.services, bus: h.bus, debounceMs: 5, log: { warn: () => {} } });
    engines.push(engine);
    h.services.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
    for (const { key } of automations) h.services.sail.setScope("board", null, key, { mode: "on" });
    return { engine, checked };
  }

  it("answers others between two automations, and looks at no more of them once Sail was paused there", async () => {
    let answered = 0;
    const { engine, checked } = setupLong((h) => {
      answered += 1;
      h.services.sail.setPaused(true);
    });
    engine.start();
    await vi.waitFor(() => expect(answered).toBe(1));
    await engine.idle();
    expect(checked).toEqual(["long"]);
  });

  it("ends where it is when the engine is stopped meanwhile", async () => {
    const { engine, checked } = setupLong(() => engine.stop());
    engine.start();
    await vi.waitFor(() => expect(checked).toEqual(["long"]));
    await engine.idle();
    expect(checked).toEqual(["long"]);
  });
});

describe("Auto-archive on a board with hundreds of tasks due", () => {
  const TASKS = 240;
  /** Runs it by itself; `turn` is asked at each of the server's turns meanwhile, with how many are archived by then. */
  async function archiving(turn: (h: ReturnType<typeof createTestHarness>, archived: number, ids: string[]) => void) {
    const h = createTestHarness();
    const s = h.services;
    const project = s.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
    const written = { phases: [{ title: "Do", steps: [{ title: "It" }] }] };
    const ids = Array.from({ length: TASKS }, (_, i) => {
      const { id } = s.tasks.create({ projectId: project.id, title: `Task ${i}`, plan: written });
      s.tasks.move(id, { status: "done" }, "user");
      return id;
    });
    s.sail.setScope("board", null, SAIL_AUTO_ARCHIVE, { mode: "on" });
    const later = Date.now() + 30 * 86_400_000;
    const engine = createSailEngine({
      services: () => s,
      bus: h.bus,
      now: () => new Date(later),
      debounceMs: 5,
      log: { warn: () => {} },
    });
    engines.push(engine);
    const archived = () => TASKS - s.tasks.summaries().length;
    const seen: number[] = [0];
    const done = new AbortController();
    const watching = (async () => {
      for (; !done.signal.aborted; await new Promise((resolve) => setImmediate(resolve))) {
        const now = archived();
        if (now === seen.at(-1)) continue;
        seen.push(now);
        turn(h, now, ids);
      }
    })();
    engine.start();
    return {
      s,
      ids,
      archived,
      async end() {
        await engine.idle();
        done.abort();
        await watching;
        return Math.max(...seen.slice(1).map((n, i) => n - seen[i]!));
      },
    };
  }

  it("lets the server answer others all along", async () => {
    const run = await archiving(() => {});
    await vi.waitFor(() => expect(run.archived()).toBe(TASKS), { timeout: 10_000 });
    expect(await run.end()).toBeLessThan(TASKS / 3);
  });

  it("leaves a task that was opened again meanwhile, and archives the rest", async () => {
    let opened: string | null = null;
    const run = await archiving((h, _archived, ids) => {
      if (opened) return;
      opened = ids.findLast((id) => h.services.tasks.summary(id).archivedAt === null)!;
      h.services.tasks.move(opened, { status: "in_progress" }, "user");
    });
    await vi.waitFor(() => expect(run.archived()).toBe(TASKS - 1), { timeout: 10_000 });
    await run.end();
    expect(run.s.tasks.summary(opened!)).toMatchObject({ archivedAt: null, status: "in_progress" });
  });

  it("stops where it is when it is switched off meanwhile", async () => {
    let off: number | null = null;
    const run = await archiving((h, archived) => {
      if (off !== null) return;
      off = archived;
      h.services.sail.setScope("board", null, SAIL_AUTO_ARCHIVE, { mode: "off" });
    });
    await vi.waitFor(() => expect(off).not.toBeNull());
    await run.end();
    expect(off).toBeLessThan(TASKS);
    expect(run.archived()).toBe(off);
  });
});

describe("waking", () => {
  /** A check that holds each of `waits` back until its time, asking for a pass then; `passes` are when it ran. */
  function setupWaits(slowCheckMs = 0) {
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 5, 10) });
    const start = Date.now();
    const waits = new Set<number>();
    const passes: number[] = [];
    const waiting = defineAutomation({
      key: "waiting",
      title: "Waiting",
      description: "Waits.",
      needsAgent: false,
      schema: z.object({}),
      fields: [],
      defaults: {},
      check: ({ now, wakeAt }) => {
        passes.push(now.getTime() - start);
        for (const at of waits) wakeAt?.(start + at);
        return [];
      },
      act: () => ({}),
    });
    const slow = defineAutomation({
      key: "slow",
      title: "Slow",
      description: "Takes its time to check.",
      needsAgent: false,
      schema: z.object({}),
      fields: [],
      defaults: {},
      check: async () => {
        await new Promise((resolve) => setTimeout(resolve, slowCheckMs));
        return [];
      },
      act: () => ({}),
    });
    const automations = slowCheckMs > 0 ? [slow, waiting] : [waiting];
    const h = createTestHarness({ integrations: { automations } });
    const engine = createSailEngine({
      services: () => h.services,
      bus: h.bus,
      debounceMs: 5,
      tickMs: 60_000,
      log: { warn: () => {} },
    });
    engines.push(engine);
    h.services.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
    for (const { key } of automations) h.services.sail.setScope("board", null, key, { mode: "on" });
    return { engine, waits, passes };
  }
  afterEach(() => void vi.useRealTimers());

  it("passes when each wait a check knows the end of is over, the earliest first, and still every minute", async () => {
    const { engine, waits, passes } = setupWaits();
    waits.add(42_000).add(10_000).add(75_000);
    engine.start();
    await vi.advanceTimersByTimeAsync(130_000);
    // The start's own pass, each wait's end, and the ticks.
    expect(passes).toEqual([expect.any(Number), 10_000, 42_000, 60_000, 75_000, 120_000]);
    expect(passes[0]).toBeLessThanOrEqual(5);
  });

  it("passes again soon for a wait that ended while the pass judging it still ran", async () => {
    const { engine, waits, passes } = setupWaits(300);
    waits.add(150);
    engine.start();
    await vi.advanceTimersByTimeAsync(10_000);
    // The first started before the wait's end, so it held it back; the second is the last.
    expect(passes).toHaveLength(2);
    expect(passes[0]).toBeLessThan(150);
    expect(passes[1]).toBeGreaterThanOrEqual(300);
  });

  it("asks for nothing at a time that has passed, or once the engine stopped", async () => {
    const { engine, waits, passes } = setupWaits();
    waits.add(-1_000).add(20_000);
    engine.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(passes).toHaveLength(1);
    engine.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(passes).toHaveLength(1);
  });

  it("passes soon when woken, once for a run of wakes", async () => {
    const { engine, passes } = setupWaits();
    engine.start();
    await vi.advanceTimersByTimeAsync(10_000);
    engine.wake();
    engine.wake();
    await vi.advanceTimersByTimeAsync(10);
    expect(passes).toHaveLength(2);
    expect(passes[1]).toBe(10_005);
  });

  it("tells the held tasks' freshness the board woke when its passes stop for longer than two ticks", async () => {
    let at = Date.UTC(2026, 0, 5, 10);
    const woke: Date[] = [];
    const h = createTestHarness();
    const engine = createSailEngine({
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
    const engine = createSailEngine({
      services: () => h.services,
      bus: h.bus,
      debounceMs: 5,
      tickMs: 1_000_000,
      now: () => clock,
      log: { warn: () => {} },
    });
    engines.push(engine);
    const s = h.services;
    const project = s.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
    s.sail.setScope("board", null, "hosted", { mode: "on" });
    const runs = () => s.sail.runsForProject(project.id).filter((r) => r.automation === "hosted");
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
    expect(s.sail.isAutoPaused("hosted", project.id)).toBe(false);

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
    expect(s.sail.runsForTask(first.id)).toEqual([
      expect.objectContaining({ status: "succeeded", dedupeKey: `hosted:${first.id}` }),
      expect.objectContaining({ deferred: "rate_limited", dedupeKey: expect.stringMatching(/^retried:/) }),
    ]);
    expect(acted).toEqual([ghe.id, first.id, second.id]);
    const retried = s.tasks
      .detail(first.id)
      .events.find((e) => e.type === "sail_run" && e.payload.status === "retried");
    expect(retried?.payload).toMatchObject({ reason: "rate_limit" });
    expect(sailRunEventText(retried!.payload)).toMatch(/will try again, now that the API rate limit has reset/);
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
