import type { TaskSummary } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createAutopilotEngine } from "../../autopilot/engine.ts";
import { sendReminders } from "../../autopilot/reminders.ts";
import { defineAutomation } from "../../autopilot/types.ts";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";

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

async function setup() {
  // Both servers stamp what they record with the real clock: it is faked, so a night can pass on both.
  vi.useFakeTimers({ toFake: ["Date"] });
  looks.length = 0;
  const pair = await createBoardAndRunner({ board: { automations: [lookOver] } });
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
  const judgeable = (t: TaskSummary) => !t.hold || freshness.settled(t.hold.machineId);
  /** The board's first pass after the wake: the reminders, as the engine sends them. */
  const remind = () => sendReminders(board.services, clock.now, judgeable);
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
  return { ...pair, project, busy, idle, freshness, remind, quiet, sleep };
}

describe("held tasks after the board wakes", () => {
  it("judges nothing about a held task until the log is read, then judges it on what the machine logged", async () => {
    const { busy, idle, freshness, machine, sync, remind, quiet, sleep } = await setup();
    sleep();
    remind();
    // Before the fix, both had gone quiet here: the board's copy of the busy task ended a day ago.
    expect(quiet()).toEqual([]);
    expect(freshness.settled(machine.id)).toBe(false);

    await sync();
    expect(freshness.settled(machine.id)).toBe(true);
    remind();
    expect(quiet()).toEqual([`#${idle.number} has gone quiet`]);
    expect(quiet()).not.toContain(`#${busy.number} has gone quiet`);
  });

  it("judges an offline machine's held tasks on what the board last had", async () => {
    const { busy, idle, net, sync, remind, quiet, sleep } = await setup();
    sleep();
    net.up = false;
    remind();
    // Not looked at the machine yet since the wake: it might still answer.
    expect(quiet()).toEqual([]);

    await expect(sync()).rejects.toThrow("Nothing answers");
    remind();
    expect(quiet()).toEqual([`#${busy.number} has gone quiet`, `#${idle.number} has gone quiet`].sort());
  });

  it("holds a look over a project with held tasks until their machine's log is read", async () => {
    const { board, project, freshness, sync, sleep } = await setup();
    board.services.autopilot.setScope("project", project.id, "look_over", { mode: "on" });
    const engine = createAutopilotEngine({
      services: () => board.services,
      bus: board.bus,
      freshness,
      tickMs: 1_000_000,
      log: { warn: () => {} },
    });
    sleep();
    await engine.pass();
    await engine.idle();
    // Not recorded either: the pass after the log is read runs it.
    expect(looks).toEqual([]);
    expect(board.services.autopilot.runsForProject(project.id)).toEqual([]);

    await sync();
    await engine.pass();
    await engine.idle();
    expect(looks).toEqual([project.id]);
  });
});
