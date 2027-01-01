import { ORCHESTRATE_ACTOR, type PlanInput } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestHarness } from "../../test/harness.ts";
import { createSailEngine, type SailEngine } from "../engine.ts";
import { placementTo } from "../../test/sail.ts";
import type { RunnerRequest, RunnerResult } from "../types.ts";
import {
  SAIL_ORCHESTRATE,
  ORCHESTRATE_BOARD_TOOLS,
  orchestrate,
  orchestrateState,
  requestOrchestrateRun,
} from "./orchestrate.ts";
import { ownersTask, projectOnMachine } from "../../test/tasks.ts";

/** On Cortex nothing starts on a task its owner hasn't approved: the tests' tasks are the owner's, approved as made. */
const plan: PlanInput = { phases: [{ title: "Do", steps: [{ title: "it" }] }] };
const MINUTE = 60_000;

const engines: SailEngine[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const engine of engines.splice(0)) engine.stop();
  vi.useRealTimers();
});

function setup(opts: { agent?: (request: RunnerRequest) => Promise<RunnerResult> } = {}) {
  // Midday, so the next slot never straddles local midnight, which it does in the last half hour of a real day.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 9, 17, 13, 44));
  let offsetMs = 0;
  const h = createTestHarness({ integrations: { automations: [orchestrate] } });
  const agentRuns: RunnerRequest[] = [];
  let n = 0;
  const machine = h.services.fleet.add({
    instanceId: "engine-1",
    name: "engine",
    routes: [{ kind: "socket", deviceId: "d-1" }],
  });
  // Placed as Cortex places it: each look is sent to the machine the project runs on, which can always take it. The
  // fake runner stands in for the job sent there.
  const toMachine = { machine: { id: machine.id, name: machine.name }, wait: null };
  const engine = createSailEngine({
    services: () => h.services,
    bus: h.bus,
    placement: placementTo(() => h.services, toMachine),
    runner: {
      start: (request) => {
        agentRuns.push(request);
        n += 1;
        return opts.agent
          ? opts.agent(request)
          : Promise.resolve({
              runner: "headless",
              result: null,
              output: { summary: `pass ${n}`, handover: `holding #${n}` },
            });
      },
    },
    now: () => new Date(Date.now() + offsetMs),
    debounceMs: 5,
    tickMs: 1_000_000,
    log: { warn: () => {} },
  });
  engines.push(engine);
  const s = h.services;
  const project = projectOnMachine(s, machine.id, "Alpha", "github.com/acme/app");
  const other = projectOnMachine(s, machine.id, "Beta", "github.com/acme/beta");
  const busyTask = (projectId = project.id) => {
    const task = ownersTask(s, { projectId, title: "Busy", plan });
    s.tasks.move(task.id, { status: "in_progress" }, "agent");
    return task;
  };
  const pass = async (laterMs = 0, { wait = true } = {}) => {
    offsetMs = laterMs;
    await engine.pass();
    if (wait) await engine.idle();
  };
  const on = (config: Record<string, unknown> = {}) =>
    s.sail.setScope("board", null, SAIL_ORCHESTRATE, { mode: "on", config });
  return { ...h, s, engine, machine, project, other, busyTask, pass, on, agentRuns };
}

describe("Orchestrate", () => {
  it("runs once per slot per project with work, task-less, headless, read-only with its served tools", async () => {
    const { s, machine, project, other, busyTask, pass, on, agentRuns } = setup();
    busyTask();
    on({ everyMinutes: 15 });
    await pass();
    await pass();
    expect(agentRuns).toHaveLength(1);
    const request = agentRuns[0]!;
    // Beta has nothing going on, so it isn't looked at.
    expect(s.sail.runsForProject(other.id)).toEqual([]);
    expect(request.run).toMatchObject({ taskId: null, projectId: project.id, automation: SAIL_ORCHESTRATE });
    expect(request.run.dedupeKey).toMatch(new RegExp(`^orchestrate:${project.id}:`));
    // Sent to the machine the project runs on: Cortex runs no agent itself.
    expect(request.run.sentTo).toEqual({ id: machine.id, name: "engine" });
    expect(request).toMatchObject({
      label: "Orchestrate · Alpha",
      access: "read-only",
      untrustedInput: true,
      // No folder here: the machine it is sent to looks in its own checkout of the project.
      repo: null,
      options: { runner: "headless", everyMinutes: 15 },
    });
    // No gh, no tool rules: its tools are served to it, bound to its project, on any provider.
    expect(request.tools).toBeUndefined();
    // Its board tools, with what it writes recorded as Orchestrate's, so its notes don't end a task's quiet; and its
    // pull requests and CI, read through the board.
    expect(request.runTools).toEqual({
      board: { tools: ORCHESTRATE_BOARD_TOOLS, projectId: project.id, actor: ORCHESTRATE_ACTOR },
      host: { projectId: project.id },
    });
    // It reads text anyone can write, so it can't flag tasks for auto-merge, or close, move or delete them, and it
    // starts sessions only through start_task_session, which goes through Sail's limits.
    for (const tool of ["update_task", "merge_task_pr", "move_task", "start_task_thread", "link"]) {
      expect(ORCHESTRATE_BOARD_TOOLS).not.toContain(tool);
    }
    expect(ORCHESTRATE_BOARD_TOOLS).toContain("start_task_session");
    expect(request.outputSchema).toMatchObject({ required: ["summary", "handover"] });
    // The prompt names the served tools, never a gh command it can't run.
    for (const tool of ["pr_status", "pr_checks", "pr_comments", "pr_diff", "ci_run", "ci_log", "ci_rerun"]) {
      expect(request.prompt).toContain(tool);
    }
    expect(request.prompt).not.toMatch(/gh (pr|api|run) /);
    expect(request.prompt).toContain("You have no `gh`, no network and no repository");

    // The next slot has nothing new to look at; the one after the task has been quiet 30 minutes looks again, and the
    // one after a long gap catches up once.
    await pass(15 * MINUTE);
    expect(agentRuns).toHaveLength(1);
    await pass(30 * MINUTE);
    expect(agentRuns).toHaveLength(2);
    await pass(4 * 60 * MINUTE);
    await pass(4 * 60 * MINUTE);
    expect(agentRuns).toHaveLength(3);
  });

  it("is never served merge_task_pr, says to leave merging to Merge ready PRs, and appends the user's instructions", async () => {
    const { busyTask, pass, on, agentRuns } = setup();
    busyTask();
    on({ instructions: "Hold anything touching the editor." });
    await pass();
    const request = agentRuns[0]!;
    expect(request.runTools?.board?.tools).not.toContain("merge_task_pr");
    expect(request.prompt).toContain("Don't merge; list what's ready");
    expect(request.prompt).toContain("Merge ready PRs");
    expect(request.prompt).not.toContain("merge_task_pr");
    expect(request.prompt).toContain("Hold anything touching the editor.");
  });

  it("looks at a quiet task ever less often, whatever it notes itself, and after a day asks the user and stops", async () => {
    const { s, busyTask, pass, on, agentRuns } = setup();
    const task = busyTask();
    on({ everyMinutes: 30 });
    const looksBy = async (minutes: number) => {
      await pass(minutes * MINUTE);
      return agentRuns.length;
    };
    expect(await looksBy(0)).toBe(1);
    expect(await looksBy(30)).toBe(2);
    // Its own note is no news: an agent a slot would otherwise run for as long as the task is stuck.
    // (The board's clock doesn't follow the engine's offset, so it is moved to when the note is written.)
    const start = Date.now();
    vi.setSystemTime(start + 31 * MINUTE);
    s.tasks.addNote(task.id, "Nudged its thread", ORCHESTRATE_ACTOR);
    vi.setSystemTime(start);
    expect(await looksBy(60)).toBe(2);
    expect(await looksBy(90)).toBe(2);
    expect(await looksBy(120)).toBe(3);
    expect(await looksBy(150)).toBe(3);
    expect(await looksBy(8 * 60)).toBe(4);
    expect(await looksBy(24 * 60)).toBe(4);
    expect(s.tasks.summary(task.id).attentionRequest).toMatchObject({ actor: ORCHESTRATE_ACTOR });
    expect(await looksBy(25 * 60)).toBe(4);
    expect(await looksBy(48 * 60)).toBe(4);
  });
});

describe("Orchestrate's Run now and state", () => {
  // The next slot depends on the day: near local midnight it falls on tomorrow.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 9, 17, 12, 0));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs at once on request, even with nothing to look at, under its own key, and only once", async () => {
    const { s, project, busyTask, pass, on, agentRuns } = setup();
    on();
    await pass();
    expect(agentRuns).toEqual([]);
    expect(orchestrateState(s, project.id, new Date()).hold).toBe("idle");

    const requested = requestOrchestrateRun(s, project.id, new Date());
    expect(requested.requestedAt).not.toBeNull();
    await pass();
    expect(agentRuns).toHaveLength(1);
    expect(agentRuns[0]!.run.dedupeKey).toBe(`orchestrate:${project.id}:manual:${requested.requestedAt}`);
    expect(agentRuns[0]!.run.summary).toBe("look over Alpha (run now)");
    await pass();
    expect(agentRuns).toHaveLength(1);
    expect(s.sail.runRequest(SAIL_ORCHESTRATE, project.id)).toBeNull();

    // Work turning up in the same slot waits for the next one: the manual run already looked.
    busyTask();
    await pass();
    expect(agentRuns).toHaveLength(1);
    await pass(30 * MINUTE);
    expect(agentRuns).toHaveLength(2);
    expect(agentRuns[1]!.run.dedupeKey).not.toContain(":manual:");
  });

  it("refuses when off, paused or already running", async () => {
    const { s, project, busyTask, pass, on } = setup({ agent: () => new Promise(() => {}) });
    const ask = () => requestOrchestrateRun(s, project.id, new Date());
    expect(ask).toThrow("Orchestrate is off in Alpha");
    on();
    s.sail.setPaused(true);
    expect(ask).toThrow("Sail is paused");
    s.sail.setPaused(false);
    s.sail.updateEngine({ maxConcurrent: 2 });
    busyTask();
    await pass(0, { wait: false });
    expect(ask).toThrow("Orchestrate is already running in Alpha");
    expect(orchestrateState(s, project.id, new Date())).toMatchObject({ running: true, requestedAt: null });
    expect(s.sail.runRequest(SAIL_ORCHESTRATE, project.id)).toBeNull();
  });

  it("holds a request at the concurrency cap, drops it when switched off or an hour old, and else starts it once", async () => {
    let finish!: () => void;
    const first = new Promise<void>((resolve) => (finish = resolve));
    const { s, project, other, engine, busyTask, pass, on, agentRuns } = setup({
      agent: async () => {
        await first;
        return { runner: "headless", result: null, output: { summary: "ok", handover: "" } };
      },
    });
    s.sail.updateEngine({ maxConcurrent: 1 });
    on();
    busyTask(other.id);
    await pass(0, { wait: false });
    const started = () => agentRuns.map((r) => r.label);
    expect(started()).toEqual(["Orchestrate · Beta"]);
    const ask = () => requestOrchestrateRun(s, project.id, new Date()).requestedAt;
    const waiting = () => s.sail.runRequest(SAIL_ORCHESTRATE, project.id);

    const asked = ask();
    expect(asked).not.toBeNull();
    await pass(0, { wait: false });
    expect(started()).toHaveLength(1);
    expect(orchestrateState(s, project.id, new Date()).requestedAt).toBe(asked);

    s.sail.setScope("project", project.id, SAIL_ORCHESTRATE, { mode: "off" });
    s.sail.setScope("project", project.id, SAIL_ORCHESTRATE, { mode: "inherit" });
    expect(waiting()).toBeNull();

    const now = Date.now();
    ask();
    vi.setSystemTime(now + 59 * MINUTE);
    expect(waiting()).not.toBeNull();
    vi.setSystemTime(now + 61 * MINUTE);
    expect(waiting()).toBeNull();
    vi.setSystemTime(now);

    ask();
    finish();
    await engine.idle();
    await pass();
    await pass();
    expect(started()).toEqual(["Orchestrate · Beta", "Orchestrate · Alpha"]);
  });
});
