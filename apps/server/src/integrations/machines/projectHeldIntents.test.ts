import type { MoveCheck, Project } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";

// Archiving or deleting a project with tasks a machine holds
// (docs/features/remote-machines.md#archiving-or-deleting-a-project-with-held-tasks): it waits for every held task of
// the project to come back, and is then carried out.

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function setup() {
  const pair = await createBoardAndRunner();
  closers.push(pair.stop);
  const { board, machine } = pair;
  const project = board.services.projects.create({ title: "App" });
  const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
  const first = board.services.tasks.create({ projectId: project.id, title: "Ship the thing", plan });
  const second = board.services.tasks.create({ projectId: project.id, title: "Ship the other thing", plan });
  const loose = board.services.tasks.create({ projectId: project.id, title: "Not held", plan });
  await board.integrations.machineSync.handOver(first.id, machine.id, "user");
  await board.integrations.machineSync.handOver(second.id, machine.id, "user");
  await pair.sync();
  const pullBack = (id: string) => board.integrations.machineSync.pullBack(id, {}, "user");
  const current = (): Project | undefined =>
    board.services.projects.list({ includeArchived: true }).find((p) => p.id === project.id);
  const intents = (id: string) => board.services.tasks.summary(id).hold?.intents ?? [];
  return { ...pair, project, plan, first, second, loose, pullBack, current, intents };
}

describe("a project with held tasks", () => {
  it("is archived once the last of them is back, not before", async () => {
    const { board, project, first, second, pullBack, current, intents } = await setup();
    const answer = board.services.projects.update(project.id, { archived: true });
    expect(answer.archivedAt).toBeNull();
    expect(answer.waiting).toMatchObject({
      action: "archive",
      taskIds: [first.id, second.id],
      tasks: [`#${first.number}`, `#${second.number}`],
      machines: ["engine"],
    });
    // One group across both held tasks, said on each.
    const [a] = intents(first.id);
    const [b] = intents(second.id);
    expect(a).toMatchObject({ action: "archive_project", targetId: first.id, projectId: project.id });
    expect(b).toMatchObject({ action: "archive_project", targetId: second.id, projectId: project.id });
    expect(board.services.tasks.detail(first.id).events.some((e) => e.type === "intent_waiting")).toBe(true);

    await pullBack(first.id);
    expect(current()?.archivedAt).toBeNull();
    expect(current()?.waiting).toMatchObject({ taskIds: [second.id] });

    await pullBack(second.id);
    expect(current()?.archivedAt).not.toBeNull();
    expect(current()?.waiting).toBeUndefined();
  });

  it("is deleted once its held tasks are back, by the board's own pass too, with tasks made meanwhile", async () => {
    const { board, machine, project, first, second, loose, plan, current } = await setup();
    board.services.projects.delete(project.id);
    expect(current()?.waiting?.action).toBe("delete");
    const later = board.services.tasks.create({ projectId: project.id, title: "Made meanwhile", plan });

    await board.integrations.machineSync.handBackFinished(machine.id);
    expect(current()).toBeUndefined();
    for (const id of [first.id, second.id, loose.id, later.id]) {
      expect(() => board.services.tasks.summary(id)).toThrow(/not found/);
    }
  });

  it("is deleted when its held tasks are taken back by force", async () => {
    const { board, project, first, second, link, current } = await setup();
    await link(false);
    board.services.projects.delete(project.id);
    await board.integrations.machineSync.pullBack(first.id, { force: true }, "user");
    expect(current()).toBeDefined();
    await board.integrations.machineSync.pullBack(second.id, { force: true }, "user");
    expect(current()).toBeUndefined();
  });

  it("is still done when a held task's own delete went first", async () => {
    const { board, project, first, second, pullBack, current } = await setup();
    board.services.tasks.delete([second.id], {}, "user");
    board.services.projects.update(project.id, { archived: true });
    await pullBack(first.id);
    await pullBack(second.id);
    expect(current()?.archivedAt).not.toBeNull();
  });

  it("lets a held task moved out after the project's delete leave before the delete", async () => {
    const { board, project, first, second, pullBack, current } = await setup();
    const elsewhere = board.services.projects.create({ title: "Elsewhere" });
    board.services.projects.delete(project.id);
    board.services.tasks.update(second.id, { projectId: elsewhere.id }, "user");
    await pullBack(first.id);
    // The last one back: its own move comes first, then the project goes without it.
    await pullBack(second.id);
    expect(current()).toBeUndefined();
    expect(board.services.tasks.summary(second.id).projectId).toBe(elsewhere.id);
  });

  it("lets a task moved out leave before the delete when its tasks all come back at once", async () => {
    const { board, machine, project, first, second, current } = await setup();
    const elsewhere = board.services.projects.create({ title: "Elsewhere" });
    board.services.projects.delete(project.id);
    board.services.tasks.update(second.id, { projectId: elsewhere.id }, "user");
    // Removing the machine ends both holds in one pass.
    await board.integrations.machines.remove(machine.id);
    expect(current()).toBeUndefined();
    expect(board.services.tasks.summary(second.id).projectId).toBe(elsewhere.id);
    expect(() => board.services.tasks.summary(first.id)).toThrow(/not found/);
  });

  it("changes nothing when asked again, and a delete replaces a waiting archive", async () => {
    const { board, project, first, intents, current } = await setup();
    board.services.projects.update(project.id, { archived: true });
    const asked = intents(first.id)[0]!;
    board.services.projects.update(project.id, { archived: true });
    expect(intents(first.id)).toEqual([asked]);

    board.services.projects.delete(project.id);
    expect(intents(first.id)).toMatchObject([{ action: "delete_project" }]);
    expect(current()?.waiting?.action).toBe("delete");
    // An archive while a delete waits does less: nothing changes.
    board.services.projects.update(project.id, { archived: true });
    expect(intents(first.id)).toMatchObject([{ action: "delete_project" }]);
  });

  it("takes the archive back when unarchived, and passes the rest of the update on", async () => {
    const { board, project, first, second, intents, current } = await setup();
    board.services.projects.update(project.id, { archived: true });
    const answer = board.services.projects.update(project.id, { archived: false, title: "Renamed" });
    expect(answer.title).toBe("Renamed");
    expect(answer.archivedAt).toBeNull();
    expect(current()?.waiting).toBeUndefined();
    expect(intents(first.id)).toEqual([]);
    expect(intents(second.id)).toEqual([]);
    for (const id of [first.id, second.id]) {
      expect(board.services.tasks.detail(id).events.some((e) => e.type === "intent_cancelled")).toBe(true);
    }
  });

  it("takes the whole wait back when it is cancelled from one held task", async () => {
    const { board, project, first, second, intents, current } = await setup();
    board.services.projects.delete(project.id);
    board.services.heldIntents.cancel(first.id, intents(first.id)[0]!.id, "user");
    expect(intents(second.id)).toEqual([]);
    expect(current()?.waiting).toBeUndefined();
  });

  it("refuses on a machine too old to give its tasks back by itself", async () => {
    const { board, machine, project, net, first, intents } = await setup();
    net.rewrite = async (path, res) => {
      if (path !== "/machine/descriptor") return res;
      const body = (await res.json()) as { capabilities: string[] };
      return Response.json({ ...body, capabilities: body.capabilities.filter((c) => c !== "releaseIfIdle") });
    };
    await board.integrations.machines.check(machine.id);
    expect(() => board.services.projects.update(project.id, { archived: true })).toThrow(
      /engine runs a version that can't give #\d+ back by itself; update it, or take #\d+ back first/,
    );
    expect(() => board.services.projects.delete(project.id)).toThrow(/can't give/);
    expect(intents(first.id)).toEqual([]);
  });

  it("refuses to hand over another of its tasks while it waits", async () => {
    const { board, machine, project, loose, current } = await setup();
    board.services.projects.update(project.id, { archived: true });
    await expect(board.integrations.machineSync.handOver(loose.id, machine.id, "user")).rejects.toThrow(
      /isn't handed over: its project is archived once #\d+, #\d+ are back from engine/,
    );
    board.services.heldIntents.cancelProject(project.id, null, "user");
    expect(current()?.waiting).toBeUndefined();
    await board.integrations.machineSync.handOver(loose.id, machine.id, "user");
    expect(board.services.tasks.summary(loose.id).hold).not.toBeNull();
  });
});

describe("through the API", () => {
  it("refuses moving a held task to another machine for a session while its project waits", async () => {
    const { board, project, first, current } = await setup();
    board.services.projects.update(project.id, { archived: true });
    const res = await board.request(`/api/tasks/${first.id}/move?to=here`);
    expect(((await res.json()) as MoveCheck).refusal).toMatchObject({
      reason: "project",
      headline: `#${first.number}'s project is archived once #${first.number}, #${first.number + 1} are back.`,
    });
    expect(board.services.tasks.summary(first.id).hold).not.toBeNull();
    expect(current()?.archivedAt).toBeNull();
  });

  it("answers a delete that waits with 202 and the project, and cancels it", async () => {
    const { board, project, current } = await setup();
    const res = await board.request(`/api/projects/${project.id}`, { method: "DELETE" });
    expect(res.status).toBe(202);
    expect(((await res.json()) as Project).waiting?.action).toBe("delete");

    const cancelled = await board.request(`/api/projects/${project.id}/waiting`, { method: "DELETE" });
    expect(cancelled.status).toBe(200);
    expect(((await cancelled.json()) as Project).waiting).toBeUndefined();
    expect(current()).toBeDefined();
  });

  it("still deletes a project with no held tasks at once", async () => {
    const { board } = await setup();
    const other = board.services.projects.create({ title: "Other" });
    const res = await board.request(`/api/projects/${other.id}`, { method: "DELETE" });
    expect(res.status).toBe(204);
  });
});
