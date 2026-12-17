import { afterEach, describe, expect, it } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { asOwner } from "../../test/signIn.ts";

// Removing a machine takes back the tasks it holds (docs/features/fleet.md), and says so in each task's log, so
// the Fleet stats (docs/features/stats.md#fleet) don't count a later finish under the removed machine.

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

describe("removing a machine that holds a task", () => {
  it("logs a forced release for the task, and a later finish counts on this board", async () => {
    const pair = await createBoardAndRunner();
    stops.push(pair.stop);
    const { board, machine } = pair;
    const remote = "github.com/acme/app";
    const project = board.services.projects.create({ title: "App", repository: remote });
    await pair.setUpFor({ id: project.id, title: "App", remote, remoteUrl: `https://${remote}` });
    await board.integrations.fleet.check(machine.id);
    const task = asOwner(() =>
      board.services.tasks.create({
        projectId: project.id,
        title: "Ship the thing",
        plan: { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] },
      }),
    );
    await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
    expect(board.services.tasks.summary(task.id).hold).not.toBeNull();

    // Another machine stays: with none set up the stats have no Fleet rows at all.
    board.services.fleet.add({
      instanceId: "instance-other",
      name: "other",
      routes: [{ kind: "socket" as const, deviceId: "device-1" }],
    });
    await board.integrations.fleet.remove(machine.id);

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
