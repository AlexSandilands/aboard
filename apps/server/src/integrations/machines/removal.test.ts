import { afterEach, describe, expect, it } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";

// Removing a machine takes back the tasks it holds (docs/features/remote-machines.md), and says so in each task's log, so
// the Machines stats (docs/features/stats.md#machines) don't count a later finish under the removed machine.

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

describe("removing a machine that holds a task", () => {
  it("logs a forced release for the task, and a later finish counts on this board", async () => {
    const pair = await createBoardAndRunner();
    stops.push(pair.stop);
    const { board, machine } = pair;
    const project = board.services.projects.create({ title: "App", workspaceRoot: "/work/app" });
    const task = board.services.tasks.create({
      projectId: project.id,
      title: "Ship the thing",
      plan: { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] },
    });
    await board.integrations.machineSync.handOver(task.id, machine.id, "user");
    expect(board.services.tasks.summary(task.id).hold).not.toBeNull();

    // Another machine stays: with none set up the stats have no Machines rows at all.
    board.services.machines.add({
      instanceId: "instance-other",
      name: "other",
      routes: [{ kind: "direct", url: "http://100.101.102.104:4318" }],
    });
    await board.integrations.machines.remove(machine.id);

    expect(board.services.tasks.summary(task.id).hold).toBeNull();
    const released = board.services.tasks.detail(task.id).events.filter((e) => e.type === "released");
    expect(released).toHaveLength(1);
    expect(released[0]).toMatchObject({ actor: "user", payload: { machine: machine.name, forced: true } });

    // Finished here after the removal: the replay of hand-overs and releases ends with a release, so this board gets it.
    board.services.tasks.move(task.id, { status: "done" }, "agent");
    // The pair's clock is fixed in January; events are stamped with the real time, so the stats read from there.
    pair.clock.now = new Date();
    const rows = (await board.services.stats.weekly(4)).machines;
    expect(rows.find((r) => r.id === null)?.tasksFinished).toBe(1);
    // Not under the removed machine, neither by its id nor by the name its hand-over event kept.
    expect(rows.map((r) => [r.name, r.tasksFinished])).toEqual([
      ["This board", 1],
      ["other", 0],
    ]);
  });
});
