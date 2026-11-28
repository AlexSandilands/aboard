import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createAutopilotEngine } from "../../autopilot/engine.ts";
import { defineAutomation } from "../../autopilot/types.ts";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { OFFLINE_AFTER_MS } from "./freshness.ts";

// After the board wakes, a held task is judged only once its machine's log has been read since
// (docs/features/remote-machines.md#after-a-wake).

const HOUR_MS = 3_600_000;
const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.useRealTimers();
});

/** Looks over a project as Orchestrate does: one candidate per project, judging every task in it. */
const looks: string[] = [];
const lookOver = defineAutomation({
  key: "look_over",
  title: "Look over",
  description: "Judges every task in the project.",
  needsAgent: false,
  judgesHeldTasks: true,
  schema: z.object({}),
  fields: [],
  defaults: {},
  check: ({ projects }) =>
    projects.map(({ project }) => ({ dedupeKey: `look:${project.id}`, summary: "look", projectId: project.id })),
  act: (candidate) => {
    looks.push(candidate.projectId!);
    return {};
  },
});

/** Acts on each In Progress task, as the board does for a machine whose runner runs no Autopilot of its own. */
const touched: string[] = [];
const touch = defineAutomation({
  key: "touch",
  title: "Touch",
  description: "Acts on each task in progress.",
  needsAgent: false,
  schema: z.object({}),
  fields: [],
  defaults: {},
  check: ({ services, projects }) =>
    projects.flatMap(({ project }) =>
      services.tasks
        .summaries({ projectId: project.id, status: "in_progress" })
        .map((t) => ({ dedupeKey: `touch:${t.id}`, summary: "touch", taskId: t.id })),
    ),
  act: (candidate) => {
    touched.push(candidate.taskId!);
    return {};
  },
});

async function setup() {
  // Both servers stamp what they record with the real clock: it is faked, so a night can pass on both.
  vi.useFakeTimers({ toFake: ["Date"] });
  looks.length = 0;
  touched.length = 0;
  const pair = await createBoardAndRunner({ board: { automations: [lookOver, touch] } });
  stops.push(pair.stop);
  const { board, machine, clock } = pair;
  clock.now = new Date();
  const project = board.services.projects.create({ title: "App", workspaceRoot: "/work/app" });
  const working = async (title: string) => {
    const task = board.services.tasks.create({ projectId: project.id, title, plan });
    board.services.tasks.move(task.id, { status: "in_progress" }, "claude");
    await board.integrations.machineSync.handOver(task.id, machine.id, "user");
    return task;
  };
  const busy = await working("Busy overnight");
  const idle = await working("Idle overnight");
  await pair.sync();
  const freshness = board.integrations.heldFreshness;
  // The board's Autopilot, on the board's clock and told of the board's freshness, as integrations/index.ts makes it.
  const engine = createAutopilotEngine({
    services: () => board.services,
    bus: board.bus,
    freshness,
    now: () => clock.now,
    tickMs: 1_000_000,
    log: { warn: () => {} },
  });
  stops.push(() => engine.stop());
  /** One pass of it: the reminders first, then the automations. */
  const pass = async () => {
    await engine.pass();
    await engine.idle();
  };
  const quiet = () =>
    board.services.notifications
      .list({ kind: "task_quiet" })
      .items.map((n) => n.title)
      .sort();
  /** The board sleeps through a day and more; the agent on the machine carries on with one task. */
  const sleep = () => {
    vi.setSystemTime(Date.now() + 26 * HOUR_MS);
    clock.now = new Date();
    pair.runner.services.tasks.addNote(busy.id, "Still at it", "claude");
    freshness.woke(clock.now);
  };
  return { ...pair, project, busy, idle, freshness, pass, quiet, sleep };
}

describe("held tasks after the board wakes", () => {
  it("judges nothing about a held task until the log is read, then judges it on what the machine logged", async () => {
    const { busy, idle, freshness, machine, sync, pass, quiet, sleep } = await setup();
    sleep();
    await pass();
    // Before the fix, both had gone quiet here: the board's copy of the busy task ended a day ago.
    expect(quiet()).toEqual([]);
    expect(freshness.settled(machine.id)).toBe(false);

    await sync();
    expect(freshness.settled(machine.id)).toBe(true);
    await pass();
    expect(quiet()).toEqual([`#${idle.number} has gone quiet`]);
    expect(quiet()).not.toContain(`#${busy.number} has gone quiet`);
  });

  it("waits out a link that is still coming back after the wake", async () => {
    const { busy, idle, net, clock, sync, pass, quiet, sleep } = await setup();
    sleep();
    // The network isn't back yet: the first rounds fail, as they do for a while after a resume.
    net.up = false;
    await expect(sync()).rejects.toThrow("Nothing answers");
    clock.now = new Date(clock.now.getTime() + 30_000);
    await expect(sync()).rejects.toThrow("Nothing answers");
    await pass();
    expect(quiet()).toEqual([]);

    net.up = true;
    await sync();
    await pass();
    expect(quiet()).toEqual([`#${idle.number} has gone quiet`]);
    expect(quiet()).not.toContain(`#${busy.number} has gone quiet`);
  });

  it("judges an offline machine's held tasks on what the board last had", async () => {
    const { busy, idle, net, clock, sync, pass, quiet, sleep } = await setup();
    sleep();
    net.up = false;
    await pass();
    // Not looked at the machine yet since the wake: it might still answer.
    expect(quiet()).toEqual([]);

    await expect(sync()).rejects.toThrow("Nothing answers");
    clock.now = new Date(clock.now.getTime() + OFFLINE_AFTER_MS);
    await expect(sync()).rejects.toThrow("Nothing answers");
    await pass();
    expect(quiet()).toEqual([`#${busy.number} has gone quiet`, `#${idle.number} has gone quiet`].sort());
  });

  it("holds a look over a project with held tasks until their machine's log is read", async () => {
    const { board, project, sync, pass, sleep } = await setup();
    board.services.autopilot.setScope("project", project.id, "look_over", { mode: "on" });
    sleep();
    await pass();
    // Not recorded either: the pass after the log is read runs it.
    expect(looks).toEqual([]);
    expect(board.services.autopilot.runsForProject(project.id)).toEqual([]);

    await sync();
    await pass();
    expect(looks).toEqual([project.id]);
  });

  it("holds a task automation the board runs over a held task until its machine's log is read", async () => {
    const { board, project, busy, idle, sync, pass, sleep } = await setup();
    board.services.autopilot.setScope("project", project.id, "touch", { mode: "on" });
    sleep();
    await pass();
    expect(touched).toEqual([]);

    await sync();
    await pass();
    expect(touched.sort()).toEqual([busy.id, idle.id].sort());
  });
});
