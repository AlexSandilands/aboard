import { SAIL_START_PLANNED, customAutomationKey } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createBoardAndRunner } from "../test/boardAndRunner.ts";
import { asOwner } from "../test/signIn.ts";
import { workOn } from "./updater.ts";

// What an update of Cortex waits for: the work on its own computer, and none of the other machines'.

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

const ELSEWHERE = { id: "elsewhere", name: "laptop" };

/** A Cortex with a task held by `machine`. */
async function cortex() {
  const pair = await createBoardAndRunner({ boardRole: "cortex" });
  stops.push(pair.stop);
  const { board, machine } = pair;
  const s = board.services;
  const project = asOwner(() => s.projects.create({ title: "App", repository: "github.com/acme/app" }));
  const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
  const task = asOwner(() => s.tasks.create({ projectId: project.id, title: "Ship it", plan }));
  asOwner(() => s.holds.place(task.id, machine.id, "user"));
  s.tasks.move(task.id, { status: "in_progress" }, "claude");
  let made = 0;
  const run = (automation: string, where: { task?: true; sentTo?: typeof ELSEWHERE; ranOn?: string }) => {
    const { task: ofTask, ...at } = where;
    const candidate = { dedupeKey: `run:${made++}`, summary: "run", taskId: ofTask && task.id, projectId: project.id };
    const { id } = s.sail.record({ automation, candidate, dryRun: false, ...at })!;
    s.sail.start(id);
    return () => s.sail.finish(id, { status: "succeeded" });
  };
  return { s, machine, task, run, on: (id: string | null) => workOn(board, id, null) };
}

describe("the work an update of Cortex waits for", () => {
  it("is a run that went to its own computer, wherever it was written down", async () => {
    const { machine, run, on } = await cortex();
    const here = { id: machine.id, name: machine.name };
    const ends = [
      run(SAIL_START_PLANNED, { task: true, ranOn: machine.id }),
      run("dream", { sentTo: here }),
      // Its script runs where the task is, which only the task says.
      run(customAutomationKey("mine"), { task: true }),
    ];
    expect(on(machine.id)).toHaveLength(3);
    // In no set order: runs made in different milliseconds are listed the other way round.
    expect(on(machine.id)).toContainEqual(expect.stringContaining("Ship it: Sail's"));
    expect(on(ELSEWHERE.id)).toEqual([]);
    for (const end of ends) end();
    expect(on(machine.id)).toEqual([]);
  });

  it("isn't another machine's, whose task it may be by now", async () => {
    const { machine, run, on } = await cortex();
    run("dream", { sentTo: ELSEWHERE });
    // Sent there, and the task moved to this computer's machine since.
    run(SAIL_START_PLANNED, { task: true, ranOn: ELSEWHERE.id });
    expect(on(machine.id)).toEqual([]);
  });

  it("is Cortex's own work, on a task of another machine too", async () => {
    const { run, on } = await cortex();
    run("merge-ready", { task: true });
    expect(on(ELSEWHERE.id)).toHaveLength(1);
    expect(on(null)).toHaveLength(1);
  });

  it("is a review of a task its own computer holds", async () => {
    const { s, machine, task, on } = await cortex();
    const { id } = s.reviews.openRound(task.id, { trigger: "manual", actor: "user" });
    s.reviews.setRoundStatus(id, "running", { actor: "user" });
    expect(on(machine.id)).toEqual([expect.stringContaining("Ship it: a review")]);
    expect(on(ELSEWHERE.id)).toEqual([]);
  });
});
