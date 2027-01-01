import { type StartT3ThreadInput } from "@repo/contracts";
import { rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import type { ThreadLink } from "../../integrations/t3/t3.ts";
import { asOwner, signInBrowser } from "../../test/signIn.ts";
import { fakeMachineT3 } from "../../test/fakeT3Socket.ts";

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

async function setup() {
  const pair = await createBoardAndRunner();
  stops.push(pair.stop);
  const { board, machine } = pair;
  const remote = "github.com/acme/app";
  const project = board.services.projects.create({ title: "App", repository: remote });
  // The user chooses the project's folder on the machine first (ADR 0019).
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
  const engine = { id: pair.runner.instanceId, name: "engine" };
  return { ...pair, project, task, engine };
}

const START: StartT3ThreadInput = {
  prompt: "Do the work",
  modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5", options: [] },
  runtimeMode: "full-access",
  workspace: { mode: "current" },
};

describe("T3 Code threads of a task a machine holds", () => {
  it("are linked with the machine, polled there and messaged through it", async () => {
    const { board, runner, machine, task, engine } = await setup();
    // What the board links once the machine's T3 Code has started a thread for the task it carried (ADR 0042).
    board.services.links.add(
      task.id,
      { t3Thread: { environmentId: "env-engine", threadId: "thread-1", machine: engine } },
      "user",
    );
    const read = vi.spyOn(runner.integrations, "linkStatus").mockResolvedValue({
      sessions: [],
      threads: [{ threadId: "thread-1", snapshot: { title: "Ship the thing", status: "working" } }],
    });
    await board.integrations.fleetSync.handBackFinished(machine.id);
    expect(read).toHaveBeenCalledWith({ sessions: [], threads: ["thread-1"] });

    const link = board.services.tasks.detail(task.id).links.find((l) => l.kind === "t3_thread") as ThreadLink;
    expect(link.ref).toEqual({ environmentId: "env-engine", threadId: "thread-1", machine: engine });
    expect(link.snapshot).toMatchObject({ status: "working" });
    // Cortex reads no thread itself: its state comes from the machine.
    await expect(board.integrations.refreshLink(link.id)).rejects.toThrow("needs a runner");
    await expect(board.integrations.messageT3Thread(link, "Carry on")).rejects.toThrow(
      "On engine: T3 Code is not running",
    );

    // Once the task is out for review, the machine hears it, which has no task to tell by.
    board.services.settings.update({ autoReview: false });
    board.services.tasks.move(task.id, { status: "review" }, "claude");
    const pr = board.services.links.add(task.id, { value: "https://github.com/acme/app/pull/7" }, "claude");
    board.services.links.setSnapshot(pr.id, {
      state: "open",
      title: "Ship the thing",
      checks: "pending",
      reviewDecision: null,
      mergeable: "unknown",
      headRef: "feat/ship",
      updatedAt: null,
    });
    await board.integrations.fleetSync.handBackFinished(machine.id);
    expect(read).toHaveBeenLastCalledWith({ sessions: [], threads: ["thread-1"], reviewing: ["thread-1"] });
    // Nor does a review asked for by hand keep it, once fixed: with auto-review off no other round comes.
    board.services.reviews.openRound(task.id, { trigger: "manual", actor: "user" });
    board.services.reviews.submit(task.id, { findings: [{ severity: "major", title: "Off by one" }] }, "reviewer");
    board.services.reviews.resolveFinding(task.id, "R1.1", { status: "fixed" }, "claude");
    await board.integrations.fleetSync.handBackFinished(machine.id);
    expect(read).toHaveBeenLastCalledWith({ sessions: [], threads: ["thread-1"], reviewing: ["thread-1"] });
    board.services.tasks.update(task.id, { autoReview: true }, "user");
    await board.integrations.fleetSync.handBackFinished(machine.id);
    expect(read).toHaveBeenLastCalledWith({ sessions: [], threads: ["thread-1"] });
  });
});

describe("T3 Code threads of a Cortex task on a machine", () => {
  it("start in the machine's T3 Code from the task carried there, and are linked on Cortex alone", async () => {
    const t3 = fakeMachineT3();
    stops.push(() => rmSync(t3.t3Home, { recursive: true, force: true }));
    const pair = await createBoardAndRunner({ boardRole: "cortex", runnerT3Home: t3.t3Home, runner: t3.overrides });
    stops.push(pair.stop);
    const { board, runner, machine, net } = pair;
    runner.services.settings.update({ t3Token: "tok" });
    const remote = "github.com/acme/app";
    const project = board.services.projects.create({ title: "App", repository: remote });
    const copied = { id: project.id, title: "App", remote, remoteUrl: `https://${remote}` };
    await pair.setUpFor(copied);
    t3.projects.push({ id: "t3-app", title: "App", workspaceRoot: runner.services.workingCopies.checkoutOf(copied)! });
    await board.integrations.fleet.check(machine.id);
    const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
    const task = asOwner(() => board.services.tasks.create({ projectId: project.id, title: "Ship it", plan }));
    await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
    expect(net.sent.map((r) => r.path)).not.toContain("/fleet/tasks");

    // Pasted into the dialog: nobody's yet. The machine has no copy to give it to, so it goes there unclaimed.
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const image = board.services.attachments.upload({
      taskId: null,
      filename: "bug.png",
      mime: "image/png",
      bytes: png,
    });

    const link = await asOwner(() =>
      board.integrations.startT3Thread(task.id, { ...START, attachmentIds: [image.id] }, "user"),
    );
    expect(net.sent).toContainEqual({ path: `/fleet/attachments/${image.id}`, method: "PUT" });
    // Started: the image is the task's on Cortex, as on a board.
    expect(board.services.attachments.forTask(task.id)).toMatchObject([{ id: image.id, filename: "bug.png" }]);
    expect(link).toMatchObject({
      kind: "t3_thread",
      ref: { environmentId: "env-engine", machine: { name: "engine" } },
    });
    expect(board.services.tasks.detail(task.id).links.filter((l) => l.kind === "t3_thread")).toHaveLength(1);
    expect(t3.socket.sent.map((f) => f.tag)).toEqual(["attachments.createUploadUrl", "orchestration.launchThread"]);
    expect(t3.uploads).toHaveLength(1);
    // Nothing of the task stays on the machine: no copy, so no link there either.
    expect(() => runner.services.tasks.summary(task.id)).toThrow("Task not found");
    expect(runner.services.links.listByKind("t3_thread")).toEqual([]);
  });
});

describe("CLI sessions of a task a machine holds", () => {
  it("aren't sent for a task the machine no longer holds, and the machine refuses one that comes without it", async () => {
    const { board, runner, task } = await setup();
    await asOwner(() => board.integrations.fleetSync.release(task.id, {}, "user"));
    const request = {
      taskId: task.id,
      harness: "claude-code",
      sessionId: null,
      label: "Implementing #1",
      workspace: { mode: "current" },
      actor: "user",
    } as const;
    expect(board.integrations.remoteWork.prepareSession(task.id, request)).toBeNull();
    await expect(runner.integrations.runnerHost.interactive.session(request)).rejects.toThrow(
      "The request came without its task",
    );
  });
});

describe("connecting a machine's T3 Code from the board", () => {
  // A change to the Fleet is the owner's, from a browser.
  const connect = async (board: Awaited<ReturnType<typeof setup>>["board"], machineId: string, value: string) =>
    (await signInBrowser(board)).request(`/api/fleet/${machineId}/t3/connect`, { method: "POST", json: { value } });

  it("passes the token straight to the machine and answers its status, read again, without the token", async () => {
    const { board, runner, machine, net } = await setup();
    expect(board.integrations.fleet.list().machines[0]!.t3).toEqual({ state: "not-running", detail: null });
    net.sent.length = 0;
    const res = await connect(board, machine.id, "cli-token");
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("cli-token");
    expect(JSON.parse(text)).toMatchObject({
      machine: { id: machine.id, t3: { state: "not-running" } },
      warning: null,
    });
    expect(runner.services.settings.t3Token()).toBe("cli-token");
    // The board's own connection is untouched, and the machine's status was read again at once.
    expect(board.services.settings.t3Token()).toBeNull();
    const paths = net.sent.map((r) => r.path);
    expect(paths.indexOf("/fleet/status")).toBeGreaterThan(paths.indexOf("/fleet/t3/connect"));
  });

  it("asks for an update first on a runner from before it, and sends it nothing", async () => {
    const { board, machine, net, link } = await setup();
    net.rewrite = async (path, res) => {
      if (path !== "/machine/descriptor") return res;
      const descriptor = (await res.json()) as { capabilities: string[] };
      return Response.json({ ...descriptor, capabilities: descriptor.capabilities.filter((c) => c !== "t3Connect") });
    };
    await link(true);
    net.sent.length = 0;
    const res = await connect(board, machine.id, "cli-token");
    expect(res.status).toBe(409);
    expect(await res.text()).toContain(
      "engine runs a version that can't connect its T3 Code from here; update it first",
    );
    expect(net.sent.some((r) => r.path === "/fleet/t3/connect")).toBe(false);
  });
});
