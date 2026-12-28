import { randomUUID } from "node:crypto";
import { approvingFrom, machineListValue, taskLabel, type TaskStatus } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reviewOnMachine } from "../fleet/cortex/reviewOnMachine.ts";
import { createReviewFallbacks } from "../integrations/reviewFallbacks.ts";
import { createBoardAndRunner } from "../test/boardAndRunner.ts";
import { asOwner } from "../test/signIn.ts";
import { createMachineToolCaller } from "./server.ts";

// move_task from an agent on a machine (docs/features/fleet.md#held-tasks): the machine takes the task it starts.
// "engine" is a real runner over the in-memory socket; "laptop" is a machine that joined and isn't connected.

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };

async function setup({ setUpThere = true } = {}) {
  const pair = await createBoardAndRunner({ boardRole: "cortex" });
  stops.push(pair.stop);
  const { board, machine } = pair;
  const { services } = board;
  const laptop = services.fleet.add({
    instanceId: randomUUID(),
    name: "laptop",
    routes: [{ kind: "socket" as const, deviceId: "device-laptop" }],
  });
  const remote = "github.com/acme/app";
  const project = asOwner(() => services.projects.create({ title: "App", repository: remote }));
  if (setUpThere) await pair.setUpFor({ id: project.id, title: "App", remote, remoteUrl: `https://${remote}` });
  await board.integrations.fleet.check(machine.id);
  const viaMachine = createMachineToolCaller(board.app, board);
  const move = async (task: string, status: TaskStatus) => {
    const { text, isError } = await viaMachine(
      { name: "move_task", arguments: { task, status }, actor: "claude" },
      machine.id,
    );
    return { text, isError: isError ?? false };
  };
  /** The owner's task, in Planned, which approves it. */
  const planned = (input: { epicId?: string; runOn?: string } = {}) =>
    asOwner(() => {
      const { id } = services.tasks.create({
        projectId: project.id,
        title: "Ship it",
        plan,
        ...(input.epicId ? { epicId: input.epicId } : {}),
      });
      if (input.runOn) services.tasks.setRunOn(id, input.runOn, "user");
      return id;
    });
  const holder = (id: string) => services.tasks.summary(id).hold?.machineName ?? null;
  const pick = (id: string, runOn: string | null) => board.integrations.chooseRunOn(id, runOn, "user", {});
  return { ...pair, services, project, laptop, move, planned, holder, pick };
}

describe("move_task from an agent on a machine", () => {
  it("gives the machine the task, over another default of its project or epic, or Any machine", async () => {
    const { services, project, laptop, move, planned, holder } = await setup();
    asOwner(() => services.projects.update(project.id, { runOn: laptop.id }));
    const epic = asOwner(() => services.tasks.create({ projectId: project.id, title: "Group", kind: "epic" }));
    asOwner(() => services.tasks.setRunOn(epic.id, laptop.id, "user"));
    for (const id of [planned(), planned({ epicId: epic.id }), planned({ runOn: "any" }), planned({ runOn: "here" })]) {
      const moved = await move(id, "in_progress");
      expect(moved).toMatchObject({ isError: false });
      expect(moved.text).toContain("engine has it now");
      expect(moved.text).toContain("Held by: engine");
      expect(holder(id)).toBe("engine");
      expect(services.tasks.detail(id).events.filter((e) => e.type === "handed_over")).toMatchObject([
        { actor: "claude on engine" },
      ]);
    }
  });

  it("refuses to start a task the user set to run on another machine, and changes nothing", async () => {
    const { services, laptop, move, planned } = await setup();
    const id = planned({ runOn: laptop.id });
    const moved = await move(id, "in_progress");
    expect(moved.isError).toBe(true);
    expect(moved.text).toContain("is set to run on laptop, not on engine, so it wasn't moved");
    expect(moved.text).toContain("start_task_thread");
    expect(services.tasks.summary(id)).toMatchObject({ status: "planned", hold: null, runOn: laptop.id });
    // Only a start is the machine's business.
    expect((await move(id, "backlog")).isError).toBe(false);
  });

  it("refuses a machine the task's own list leaves out, and takes one it has", async () => {
    const { services, project, machine, laptop, move, planned, holder } = await setup();
    const third = services.fleet.add({
      instanceId: randomUUID(),
      name: "studio",
      routes: [{ kind: "socket" as const, deviceId: "device-studio" }],
    });
    const cases = [
      [machineListValue("only", [laptop.id, third.id]), "is set to run on laptop or studio, not on engine"],
      [machineListValue("except", [machine.id]), "is set to run on any machine but engine, not on engine"],
    ] as const;
    for (const [runOn, why] of cases) {
      const id = planned({ runOn });
      const moved = await move(id, "in_progress");
      expect(moved.isError).toBe(true);
      expect(moved.text).toContain(why);
      expect(services.tasks.summary(id)).toMatchObject({ status: "planned", hold: null, runOn });
    }
    const listed = planned({ runOn: machineListValue("only", [machine.id, laptop.id]) });
    expect((await move(listed, "in_progress")).isError).toBe(false);
    expect(holder(listed)).toBe("engine");
    // A project's list is where its tasks go by themselves, as its machine is: a session may be started elsewhere.
    asOwner(() => services.projects.update(project.id, { runOn: machineListValue("except", [machine.id]) }));
    const follows = planned();
    expect((await move(follows, "in_progress")).isError).toBe(false);
    expect(holder(follows)).toBe("engine");
  });

  it("can't take a new task made for other machines, though its project isn't set up on them", async () => {
    const { board, services, project, machine, laptop, move, holder } = await setup();
    const studio = services.fleet.add({
      instanceId: randomUUID(),
      name: "studio",
      routes: [{ kind: "socket" as const, deviceId: "device-studio" }],
    });
    const { machineProjects } = board.integrations;
    const state = machineProjects.state.bind(machineProjects);
    vi.spyOn(machineProjects, "state").mockImplementation((machineId, projectId) =>
      machineId === laptop.id || machineId === studio.id ? "not-set-up" : state(machineId, projectId),
    );
    const make = createMachineToolCaller(board.app, board);
    for (const machines of [["laptop", "studio"], ["laptop"]]) {
      for (const [name, extra] of [
        ["create_task", plan],
        ["add_to_backlog", {}],
      ] as const) {
        const args = { projectId: project.id, title: "Theirs", machines, ...extra };
        const made = await make({ name, arguments: args, actor: "claude" }, machine.id);
        expect(made.isError ?? false).toBe(false);
        const id = services.tasks.resolveId(/#\d+/.exec(made.text)![0]);
        if (name === "add_to_backlog") services.plans.setPlan(id, plan, "user");
        // Approved, so only its machines stand in the way.
        asOwner(() => services.approvals.approve(id, services.tasks.summary(id).gate!.version ?? ""));
        const status = services.tasks.summary(id).status;
        const moved = await move(id, "in_progress");
        expect(moved.isError).toBe(true);
        expect(moved.text).toContain(`is set to run on ${machines.join(" or ")}, not on engine`);
        expect(services.tasks.summary(id).status).toBe(status);
        expect(holder(id)).toBeNull();
      }
    }
  });

  it("still moves a task the machine can't take, and says why it has none", async () => {
    const { services, machine, project, move, planned, holder } = await setup();
    const unapproved = services.tasks.create({ projectId: project.id, title: "Not read yet", plan }).id;
    const waits = await move(unapproved, "in_progress");
    expect(waits).toMatchObject({ isError: false });
    expect(waits.text).toContain("The task is on no machine, as engine can't take it:");
    expect(waits.text).toContain("needs approval");

    services.fleet.update(machine.id, { takesWork: "no" });
    const id = planned();
    const moved = await move(id, "review");
    expect(moved).toMatchObject({ isError: false });
    expect(moved.text).toContain("engine doesn't take new work");
    for (const [task, status] of [
      [unapproved, "in_progress"],
      [id, "review"],
    ] as const) {
      expect(services.tasks.summary(task).status).toBe(status);
      expect(holder(task)).toBeNull();
    }
  });

  it("still moves one whose project isn't set up there", async () => {
    const { services, move, planned, holder } = await setup({ setUpThere: false });
    const id = planned();
    const moved = await move(id, "in_progress");
    expect(moved.text).toMatch(/on no machine, as engine can't take it: App isn't set up on engine/);
    expect([services.tasks.summary(id).status, holder(id)]).toEqual(["in_progress", null]);
  });

  it("places nothing when the move itself is refused, or finishes the task", async () => {
    const { services, project, move, planned, holder } = await setup();
    const { id: unplanned } = asOwner(() => services.tasks.create({ projectId: project.id, title: "No plan" }));
    expect((await move(unplanned, "in_progress")).text).toContain("PLAN_REQUIRED");
    const finished = planned();
    await move(finished, "done");
    for (const id of [unplanned, finished]) {
      expect(holder(id)).toBeNull();
      expect(services.tasks.detail(id).events.some((e) => e.type === "handed_over")).toBe(false);
    }
  });

  it("names no machine for a task whose merged pull request finishes it as it enters Review", async () => {
    const { services, move, planned } = await setup();
    const id = planned();
    const link = services.links.add(id, { value: "https://github.com/acme/app/pull/5" }, "claude");
    services.links.setSnapshot(link.id, {
      state: "merged",
      title: "Ship it",
      checks: "passing",
      reviewDecision: null,
      mergeable: "unknown",
      headRef: "feature",
      headOid: "abc",
      updatedAt: new Date().toISOString(),
    });
    const moved = await move(id, "review");
    expect(moved.text).toContain("it went on to Done");
    expect(moved.text).not.toContain("has it now");
  });

  it("leaves epics, manual tasks and one a machine holds already as they were", async () => {
    const { services, project, laptop, board, machine, move, planned, holder } = await setup();
    const epic = asOwner(() => services.tasks.create({ projectId: project.id, title: "Group", kind: "epic" }));
    expect((await move(epic.id, "in_progress")).text).toContain("is an epic");
    const manual = asOwner(() => services.tasks.create({ projectId: project.id, title: "Call them", manual: true }));
    const called = await move(manual.id, "in_progress");
    expect(called).toMatchObject({ isError: false });
    expect(called.text).not.toContain("no machine");
    expect(holder(manual.id)).toBeNull();

    const held = planned({ runOn: laptop.id });
    asOwner(() => services.holds.place(held, laptop.id, "user"));
    expect(await move(held, "in_progress")).toMatchObject({ isError: false });
    expect(holder(held)).toBe("laptop");

    // Two agents at once: one hold.
    const both = planned();
    const moves = await Promise.all([move(both, "in_progress"), move(both, "in_progress")]);
    expect(moves.map((m) => m.isError)).toEqual([false, false]);
    expect(services.tasks.detail(both).events.filter((e) => e.type === "handed_over")).toHaveLength(1);
    expect(board.services.holds.get(both)?.machineId).toBe(machine.id);
  });

  it("places nothing for a move made on the board itself", async () => {
    const { board, planned, holder } = await setup();
    const id = planned();
    const res = await board.request("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "move_task", arguments: { task: id, status: "in_progress" } },
      }),
    });
    const text = await res.text();
    expect(text).toContain("to In Progress");
    expect(text).not.toContain("no machine, as");
    expect(holder(id)).toBeNull();
  });

  it("has its review rounds nudged in the thread there", async () => {
    const { board, services, runner, move, planned } = await setup();
    services.settings.update({ autoReview: true });
    const id = planned();
    const engine = { id: runner.instanceId, name: "engine" };
    services.links.add(id, { t3Thread: { environmentId: "env", threadId: "thread-1", machine: engine } }, "claude");
    const moved = await move(id, "review");
    expect(moved.text).toContain("review round 1");
    const nudged: Array<string | undefined> = [];
    const watchdog = createReviewFallbacks({
      services: () => services,
      t3: {
        sendToThread: (link) => {
          nudged.push(link.ref.machine?.name);
          return Promise.resolve();
        },
      },
      reviewOn: reviewOnMachine(board.integrations.remoteWork),
      graceMs: 0,
      agentGraceMs: 0,
      log: { warn: () => {} },
    });
    await watchdog.tick();
    expect(nudged).toEqual(["engine"]);
  });
});

describe("picking a machine for a started task that has none", () => {
  /** The owner drags the card, which puts it on no machine. */
  const dragged = (s: Awaited<ReturnType<typeof setup>>, status: TaskStatus) => {
    const id = s.planned();
    asOwner(() => s.services.tasks.move(id, { status }, "user"));
    return id;
  };

  it("puts it there at once, and then keeps it there", async () => {
    const s = await setup();
    for (const status of ["in_progress", "review"] as const) {
      const id = dragged(s, status);
      const placed = await asOwner(() => s.pick(id, s.machine.id));
      expect(placed).toMatchObject({ status, runOn: s.machine.id, hold: { machineId: s.machine.id } });
      await expect(asOwner(() => s.pick(id, s.laptop.id))).rejects.toMatchObject({ code: "CONFLICT" });
    }
  });

  it("saves nothing when the machine can't take it, saying why", async () => {
    const s = await setup();
    const id = dragged(s, "in_progress");
    await expect(asOwner(() => s.pick(id, s.laptop.id))).rejects.toThrow("laptop isn't connected");
    // It goes now, so it needs a machine by name.
    for (const none of [null, "here", "any"]) {
      await expect(asOwner(() => s.pick(id, none))).rejects.toMatchObject({ code: "VALIDATION" });
    }
    expect(s.services.tasks.summary(id)).toMatchObject({ runOn: null, hold: null });
  });

  it("approves a task that waited for it, as handing it over does, only as the user saw it", async () => {
    const s = await setup();
    const { id } = s.services.tasks.create({ projectId: s.project.id, title: "Not read yet", plan });
    asOwner(() => s.services.tasks.move(id, { status: "in_progress" }, "user"));
    const pick = (approving?: string) =>
      asOwner(() => s.board.integrations.chooseRunOn(id, s.machine.id, "user", { approving }));
    await expect(pick()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(s.holder(id)).toBeNull();
    await pick(s.services.tasks.detail(id).gate!.version!);
    expect(s.holder(id)).toBe("engine");
  });

  it("approves nothing that was changed after the menu was opened", async () => {
    const s = await setup();
    const version = (id: string) => s.services.tasks.detail(id).gate?.version;
    // What the panel sends: the text read as the menu opened, on the machine shown now.
    const pick = (id: string, read: string | null | undefined) =>
      asOwner(() =>
        s.board.integrations.chooseRunOn(id, s.machine.id, "user", { approving: approvingFrom(read, version(id)) }),
      );

    const { id: waiting } = s.services.tasks.create({ projectId: s.project.id, title: "Not read yet", plan });
    asOwner(() => s.services.tasks.move(waiting, { status: "in_progress" }, "user"));
    // One that needed nothing as the menu opened, and does since.
    const approved = dragged(s, "in_progress");
    for (const id of [waiting, approved]) {
      const read = version(id);
      expect(read == null).toBe(id === approved);
      s.services.tasks.update(id, { description: "Do something else" }, "claude");
      expect(version(id)).toBeTruthy();
      expect(version(id)).not.toBe(read);
      await expect(pick(id, read)).rejects.toMatchObject({ code: "CONFLICT" });
      expect(s.services.tasks.summary(id)).toMatchObject({ runOn: null, hold: null });
      // Read again, it goes.
      await pick(id, version(id));
      expect(s.holder(id)).toBe("engine");
    }
  });

  it("starts and approves nothing with a pick made before the task was started", async () => {
    const s = await setup();
    for (const status of ["in_progress", "review"] as const) {
      const { id } = s.services.tasks.create({ projectId: s.project.id, title: "Not read yet", plan });
      // The owner picks where it will run while it is in Planned; it is moved before the pick arrives.
      asOwner(() => s.services.tasks.move(id, { status }, "user"));
      const version = s.services.tasks.detail(id).gate?.version;
      expect(version).toBeTruthy();
      await expect(asOwner(() => s.board.integrations.chooseRunOn(id, s.machine.id, "user"))).rejects.toMatchObject({
        code: "CONFLICT",
      });
      expect(s.services.tasks.summary(id)).toMatchObject({ runOn: null, hold: null });
      expect(s.services.tasks.detail(id).gate?.version).toBe(version);
    }
  });

  it("is refused to anyone but the user on the machine its project or epic runs on too", async () => {
    const s = await setup();
    const onProject = dragged(s, "in_progress");
    asOwner(() => s.services.projects.update(s.project.id, { runOn: s.machine.id }));
    const epic = asOwner(() => s.services.tasks.create({ projectId: s.project.id, title: "Group", kind: "epic" }));
    asOwner(() => s.services.tasks.setRunOn(epic.id, s.machine.id, "user"));
    const onEpic = s.planned({ epicId: epic.id });
    asOwner(() => s.services.tasks.move(onEpic, { status: "review" }, "user"));
    for (const id of [onProject, onEpic]) {
      await expect(s.pick(id, s.machine.id)).rejects.toMatchObject({ code: "NEEDS_APPROVAL" });
      expect(s.services.tasks.summary(id)).toMatchObject({ runOn: null, hold: null });
    }
  });

  it("is the user's alone, and a finished task stays as it is", async () => {
    const s = await setup();
    const id = dragged(s, "in_progress");
    await expect(s.pick(id, s.machine.id)).rejects.toMatchObject({ code: "NEEDS_APPROVAL" });
    expect(() => s.services.tasks.setRunOn(id, s.machine.id, "claude")).toThrow(
      `${taskLabel(s.services.tasks.summary(id))} has started and no machine has it: the user picks one`,
    );
    expect(s.holder(id)).toBeNull();
    const done = dragged(s, "done");
    await expect(asOwner(() => s.pick(done, s.machine.id))).rejects.toMatchObject({ code: "CONFLICT" });
  });
});
