import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { DeleteTasksResult, TaskDetail } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { createTestHarness } from "../../test/harness.ts";
import { HAND_BACK_RETRY_MS } from "./sync.ts";

// Archive, delete and move on a task a machine holds (docs/features/remote-machines.md#archiving-deleting-and-moving-a-held-task):
// none is refused; each waits for the machine to give the task back, and is then carried out.

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function setup() {
  const pair = await createBoardAndRunner();
  closers.push(pair.stop);
  const { board, machine } = pair;
  const project = board.services.projects.create({ title: "App" });
  const elsewhere = board.services.projects.create({ title: "Elsewhere" });
  const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
  const task = board.services.tasks.create({ projectId: project.id, title: "Ship the thing", plan });
  await board.integrations.machineSync.handOver(task.id, machine.id, "user");
  await pair.sync();
  /** The board's pass that takes back finished tasks, and those with an action waiting. */
  const pass = () => board.integrations.machineSync.handBackFinished(machine.id);
  const held = () => board.services.tasks.summary(task.id).hold;
  const gone = () => board.services.tasks.trash().some((t) => t.id === task.id);
  return { ...pair, project, elsewhere, plan, task, pass, held, gone };
}

async function connect(h: ReturnType<typeof createTestHarness>) {
  const client = new Client({ name: "claude-code", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("http://127.0.0.1:4317/mcp"), {
    fetch: (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const headers = new Headers(init?.headers);
      headers.set("host", "127.0.0.1:4317");
      return Promise.resolve(h.app.request(url.pathname + url.search, { ...init, headers }));
    },
  });
  await client.connect(transport);
  closers.push(() => client.close());
  return client;
}

const text = (result: Awaited<ReturnType<Client["callTool"]>>): string =>
  (result as CallToolResult).content.map((c) => (c.type === "text" ? c.text : "")).join("\n");

describe("an action on a task a machine holds", () => {
  it("archives it once the machine gives it back, not before", async () => {
    const { board, task, pass, held } = await setup();
    const detail = board.services.tasks.update(task.id, { archived: true }, "user");
    expect(detail.archivedAt).toBeNull();
    expect(detail.hold?.intents).toMatchObject([{ action: "archive", targetId: task.id }]);
    expect(detail.events.some((e) => e.type === "intent_waiting")).toBe(true);

    await pass();
    expect(held()).toBeNull();
    const back = board.services.tasks.detail(task.id);
    expect(back.archivedAt).not.toBeNull();
    expect(back.events.filter((e) => e.type === "released")).toHaveLength(1);
  });

  it("moves it to another project and deletes it the same way", async () => {
    const { board, task, elsewhere, pass, gone } = await setup();
    board.services.tasks.update(task.id, { projectId: elsewhere.id }, "user");
    expect(board.services.tasks.summary(task.id).projectId).not.toBe(elsewhere.id);
    expect(board.services.tasks.delete([task.id], {}, "user")).toEqual([]);
    expect(board.services.heldIntents.deleting([task.id])).toEqual([task.id]);

    await pass();
    // In the order asked: moved, then deleted.
    expect(gone()).toBe(true);
    const trashed = board.services.tasks.trash().find((t) => t.id === task.id);
    expect(trashed?.projectId).toBe(elsewhere.id);
  });

  it("lets the last move asked for win, and a move back, or an unarchive, take it back", async () => {
    const { board, task, project, elsewhere, held } = await setup();
    const third = board.services.projects.create({ title: "Third" });
    board.services.tasks.update(task.id, { projectId: elsewhere.id }, "user");
    board.services.tasks.update(task.id, { projectId: third.id }, "user");
    expect(held()?.intents).toMatchObject([{ action: "move_project", projectId: third.id }]);
    board.services.tasks.update(task.id, { projectId: project.id }, "user");
    expect(held()?.intents).toEqual([]);

    board.services.tasks.update(task.id, { archived: true }, "user");
    board.services.tasks.update(task.id, { archived: true }, "user");
    expect(held()?.intents).toHaveLength(1);
    board.services.tasks.update(task.id, { archived: false }, "user");
    expect(held()?.intents).toEqual([]);
    expect(board.services.tasks.detail(task.id).events.some((e) => e.type === "intent_cancelled")).toBe(true);
  });

  it("still passes the rest of an update on to the machine", async () => {
    const { board, runner, task, sync, held } = await setup();
    board.services.tasks.update(task.id, { archived: true, title: "Renamed" }, "user");
    expect(held()?.intents).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await sync();
    expect(runner.services.tasks.summary(task.id).title).toBe("Renamed");
  });

  it("waits while the machine is offline, and goes on once it is back", async () => {
    const { board, task, link, pass, held } = await setup();
    await link(false);
    board.services.tasks.update(task.id, { archived: true }, "user");
    await pass();
    expect(held()).not.toBeNull();
    expect(board.services.tasks.summary(task.id).archivedAt).toBeNull();

    await link(true);
    await pass();
    expect(held()).toBeNull();
    expect(board.services.tasks.summary(task.id).archivedAt).not.toBeNull();
  });

  it("is done at once when the task is taken back by force, as a delete while offline is", async () => {
    const { board, machine, task, link, gone } = await setup();
    await link(false);
    board.services.tasks.delete([task.id], {}, "user");
    expect(gone()).toBe(false);
    const back = await board.integrations.machineSync.pullBack(task.id, { force: true }, "user");
    expect(back).toBeNull();
    expect(gone()).toBe(true);
    expect(board.services.holds.forMachine(machine.id)).toEqual([]);
  });

  it("is done at once when the machine is removed", async () => {
    const { board, machine, task, gone } = await setup();
    board.services.tasks.delete([task.id], {}, "user");
    await board.integrations.machines.remove(machine.id);
    expect(gone()).toBe(true);
  });

  it("is done by the board's own read once the machine gives the task back by itself", async () => {
    const { board, runner, task } = await setup();
    board.services.tasks.update(task.id, { archived: true }, "user");
    // Given back from the machine's side: the board's pass never asked for it.
    runner.services.workingCopies.release(task.id);
    board.integrations.machineSync.start();
    await vi.waitFor(() => expect(board.services.tasks.summary(task.id).archivedAt).not.toBeNull(), {
      timeout: 10_000,
    });
  });

  it("is done after a pull-back by hand too", async () => {
    const { board, task } = await setup();
    board.services.tasks.update(task.id, { archived: true }, "user");
    const back = await board.integrations.machineSync.pullBack(task.id, {}, "user");
    expect(back?.archivedAt).not.toBeNull();
    expect(back?.hold).toBeNull();
  });

  it("waits while an agent's session there is busy, and goes on once it isn't", async () => {
    const { board, runner, task, sync, pass, held, clock } = await setup();
    const link = runner.services.links.add(
      task.id,
      { agentSession: { harness: "claude-code", sessionId: "6f0c1d2e-3a4b-4c5d-8e9f-0a1b2c3d4e5f", cwd: "/w" } },
      "claude",
    );
    runner.services.links.setSnapshot(link.id, { status: "busy", inApp: false });
    await sync();
    board.services.tasks.update(task.id, { archived: true }, "user");
    await pass();
    expect(held()?.intents).toHaveLength(1);

    runner.services.links.setSnapshot(link.id, { status: "idle", inApp: false });
    await sync();
    clock.now = new Date(clock.now.getTime() + HAND_BACK_RETRY_MS);
    await pass();
    expect(held()).toBeNull();
    expect(board.services.tasks.summary(task.id).archivedAt).not.toBeNull();
  });
});

describe("an epic whose action takes a held task along", () => {
  it("archives the epic with its tasks once the held one is back", async () => {
    const { board, runner, project, task, sync, pass } = await setup();
    const epic = board.services.tasks.create({ projectId: project.id, title: "Epic", kind: "epic" });
    board.services.tasks.update(task.id, { epicId: epic.id }, "user");
    runner.services.tasks.move(task.id, { status: "done" }, "claude");
    await sync();
    // Done and held: the board would hand it back by itself anyway; the epic's archive waits for that.
    const asked = board.services.tasks.update(epic.id, { archived: true }, "user");
    expect(asked.archivedAt).toBeNull();
    expect(board.services.tasks.summary(task.id).hold?.intents).toMatchObject([
      { action: "archive", targetId: epic.id },
    ]);

    await pass();
    expect(board.services.tasks.summary(epic.id).archivedAt).not.toBeNull();
    expect(board.services.tasks.summary(task.id).archivedAt).not.toBeNull();
  });

  it("still refuses an epic with open tasks, as for any epic", async () => {
    const { board, project, task } = await setup();
    const epic = board.services.tasks.create({ projectId: project.id, title: "Epic", kind: "epic" });
    board.services.tasks.update(task.id, { epicId: epic.id }, "user");
    expect(() => board.services.tasks.update(epic.id, { archived: true }, "user")).toThrow(/still has open tasks/);
    expect(board.services.tasks.summary(task.id).hold?.intents).toEqual([]);
  });

  it("deletes the epic with its tasks once the held one is back", async () => {
    const { board, project, plan, task, pass, gone } = await setup();
    const epic = board.services.tasks.create({ projectId: project.id, title: "Epic", kind: "epic" });
    const loose = board.services.tasks.create({ projectId: project.id, title: "Not held", plan });
    board.services.tasks.update(task.id, { epicId: epic.id }, "user");
    board.services.tasks.update(loose.id, { epicId: epic.id }, "user");
    expect(board.services.tasks.delete([epic.id], { withTasks: true }, "user")).toEqual([]);
    expect(board.services.tasks.summary(loose.id).id).toBe(loose.id);

    await pass();
    expect(gone()).toBe(true);
    expect(board.services.tasks.trash().map((t) => t.id)).toEqual(expect.arrayContaining([epic.id, loose.id]));
  });
});

describe("through the API", () => {
  it("says what waits in the delete's answer, and cancels from the task", async () => {
    const { board, task, held } = await setup();
    const res = await board.request(`/api/tasks/${task.id}`, { method: "DELETE" });
    expect((await res.json()) as DeleteTasksResult).toEqual({ deleted: [], waiting: [task.id] });
    const intent = held()!.intents![0]!;

    const cancelled = await board.request(`/api/tasks/${task.id}/held-intents/${intent.id}`, { method: "DELETE" });
    expect(cancelled.status).toBe(200);
    expect(((await cancelled.json()) as TaskDetail).hold?.intents).toEqual([]);

    await board.request(`/api/tasks/${task.id}`, { method: "PATCH", json: { archived: true } });
    expect(held()?.intents).toHaveLength(1);
    await board.request(`/api/tasks/${task.id}/held-intents?action=archive`, { method: "DELETE" });
    expect(held()?.intents).toEqual([]);
  });

  it("tells an agent the archive waits for the machine", async () => {
    const { board, task } = await setup();
    const client = await connect(board);
    const result = await client.callTool({ name: "update_task", arguments: { task: task.id, archived: true } });
    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain("Waiting for engine: archive.");
    const read = await client.callTool({ name: "get_task", arguments: { task: task.id } });
    expect(text(read)).toContain("asked to archive once engine gives it back");
  });
});

describe("an epic waiting for a held task, as an agent and the board see it", () => {
  it("says on the epic what waits and for which task", async () => {
    const { board, runner, project, task, sync } = await setup();
    const epic = board.services.tasks.create({ projectId: project.id, title: "Epic", kind: "epic" });
    board.services.tasks.update(task.id, { epicId: epic.id }, "user");
    runner.services.tasks.move(task.id, { status: "done" }, "claude");
    await sync();
    const client = await connect(board);
    const result = await client.callTool({ name: "update_task", arguments: { task: epic.id, archived: true } });
    expect(text(result)).toContain(`Waiting for #${task.number} to come back from engine: archive.`);
    expect(board.services.tasks.summary(epic.id).waitingOnHeld).toEqual([
      { action: "archive", tasks: [`#${task.number}`], machines: ["engine"] },
    ]);
    // Cancelled from the epic: nothing waits on the held task either.
    board.services.heldIntents.cancelOn(epic.id, "archive", "user");
    expect(board.services.tasks.summary(epic.id).waitingOnHeld).toBeUndefined();
    expect(board.services.tasks.summary(task.id).hold?.intents).toEqual([]);
  });
});

describe("what is refused at once", () => {
  it("refuses a move into an epic of another project, and leaves nothing waiting", async () => {
    const { board, task, project, elsewhere, held } = await setup();
    const epic = board.services.tasks.create({ projectId: project.id, title: "Epic here", kind: "epic" });
    expect(() => board.services.tasks.update(task.id, { projectId: elsewhere.id, epicId: epic.id }, "user")).toThrow(
      /is in another project/,
    );
    expect(held()?.intents).toEqual([]);
  });

  it("leaves nothing waiting when the rest of the update is refused", async () => {
    const { board, task, held } = await setup();
    expect(() => board.services.tasks.update(task.id, { archived: true, epicId: "nope" }, "user")).toThrow(/nope/);
    expect(held()?.intents).toEqual([]);
  });

  it("refuses on a machine too old to give the task back by itself", async () => {
    const { board, machine, task, net, held } = await setup();
    net.rewrite = async (path, res) => {
      if (path !== "/machine/descriptor") return res;
      const body = (await res.json()) as { capabilities: string[] };
      return Response.json({ ...body, capabilities: body.capabilities.filter((c) => c !== "releaseIfIdle") });
    };
    await board.integrations.machines.check(machine.id);
    expect(() => board.services.tasks.update(task.id, { archived: true }, "user")).toThrow(
      /engine runs a version that can't give #\d+ back by itself; update it, or take #\d+ back first/,
    );
    expect(() => board.services.tasks.delete([task.id], {}, "user")).toThrow(/can't give/);
    expect(held()?.intents).toEqual([]);
  });
});

describe("moving a held task to another board", () => {
  it("is refused by the other board, naming the machine that holds it", async () => {
    const { board, project, task } = await setup();
    const info = {
      remotes: {},
      busyTaskIds: board.services.backup.busyTaskIds(),
      heldBy: board.services.backup.heldBy(),
    };
    expect(info.heldBy).toEqual({ [task.id]: "engine" });

    const other = createTestHarness();
    const there = other.services.projects.create({ title: "App" });
    const dump = board.services.backup.dump();
    const offered = other.services.backup.offer(dump, info).find((t) => t.taskId === task.id);
    expect(offered).toMatchObject({ busy: true, heldBy: "engine" });
    const [moved] = other.services.backup.importTasks(dump, [task.id], {
      mode: "move",
      projectMap: { [project.id]: there.id },
      source: { folder: "desk", instanceId: board.instanceId },
      machineName: "laptop",
      info,
      remotes: new Map(),
      attachmentsFrom: null,
      actor: "user",
    });
    expect(moved).toMatchObject({
      ok: false,
      error: "engine holds it on desk's board; take it back from engine there first, then move it",
    });
  });

  it("leaves what waited behind when the task moved away anyway", async () => {
    const { board, task } = await setup();
    board.services.tasks.update(task.id, { archived: true }, "user");
    board.services.backup.applyTransfer(
      {
        transferId: "t1",
        taskId: task.id,
        fromInstanceId: board.instanceId,
        from: "desk",
        toInstanceId: "other",
        toMachine: "laptop",
        toNumber: 9,
        at: new Date().toISOString(),
        sourceUpdatedAt: new Date().toISOString(),
      } as never,
      { actor: "laptop" },
    );
    expect(board.services.tasks.summary(task.id).hold).toBeNull();
    expect(board.services.heldIntents.waitingFor([task.id]).size).toBe(0);
  });
});
