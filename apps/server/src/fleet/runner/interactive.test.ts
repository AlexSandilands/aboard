import { type StartT3ThreadInput, T3_NOT_ANSWERING, type T3IntegrationStatus } from "@repo/contracts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import type { ThreadLink } from "../../integrations/t3/t3.ts";
import { asOwner, signInBrowser } from "../../test/signIn.ts";
import { fakeMachineT3 } from "../../test/fakeT3Socket.ts";
import { machineT3Status } from "./runnerInteractive.ts";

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
  it("take the dialog's pasted images to the machine before the start", async () => {
    const { board, runner, task, net } = await setup();
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    // Pasted into the dialog: nobody's yet, until a launch claims it.
    const image = board.services.attachments.upload({
      taskId: null,
      filename: "bug.png",
      mime: "image/png",
      bytes: png,
    });
    await expect(
      asOwner(() => board.integrations.startT3Thread(task.id, { ...START, attachmentIds: [image.id] }, "user")),
    ).rejects.toThrow("On engine: T3 Code is not running");
    const sent = net.sent.map((r) => r.path);
    expect(sent.indexOf(`/fleet/attachments/${image.id}`)).toBeLessThan(sent.indexOf("/fleet/t3"));
    // The machine has no copy of the task to give it to (ADR 0042): it keeps the image unclaimed.
    expect(runner.services.attachments.read(image.id)).toMatchObject({
      attachment: { filename: "bug.png", taskId: null },
      bytes: Buffer.from(png),
    });
    // The start failed: the image stays the dialog's here, to try again with.
    expect(board.services.attachments.forTask(task.id)).toEqual([]);
  });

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

  it("linked by an agent on the machine name the machine", async () => {
    const { runner, engine } = await setup();
    const { input } = await runner.integrations.resolveLinkInput({
      t3Thread: { environmentId: "env-engine", threadId: "thread-2" },
    });
    expect(input.t3Thread).toEqual({ environmentId: "env-engine", threadId: "thread-2", machine: engine });
  });

  it("aren't sent anywhere for a task the board holds", async () => {
    const { board, project } = await setup();
    const own = asOwner(() =>
      board.services.tasks.create({
        projectId: project.id,
        title: "Mine",
        plan: { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] },
      }),
    );
    expect(board.integrations.remoteWork.t3(own.id, { op: "options", taskId: own.id })).toBeNull();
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

  it("give the board's model pickers the machine's T3 Code models, Cortex having no T3 Code of its own", async () => {
    const t3 = fakeMachineT3();
    stops.push(() => rmSync(t3.t3Home, { recursive: true, force: true }));
    const pair = await createBoardAndRunner({ boardRole: "cortex", runnerT3Home: t3.t3Home, runner: t3.overrides });
    stops.push(pair.stop);
    const { board, runner, machine } = pair;
    // Not connected there yet: nothing to read the models from.
    await board.integrations.fleet.check(machine.id);
    await expect(board.integrations.t3ModelCatalog()).rejects.toMatchObject({ code: "NEEDS_RUNNER" });
    runner.services.settings.update({ t3Token: "tok" });
    await runner.integrations.testT3();
    await board.integrations.fleet.check(machine.id);
    expect(board.integrations.fleet.list().machines[0]?.t3?.state).toBe("connected");
    const catalog = await board.integrations.t3ModelCatalog();
    expect(catalog.providers).toMatchObject([{ instanceId: "claudeAgent", models: [{ slug: "claude-opus-5-5" }] }]);
    expect(t3.socket.sent.map((f) => f.tag)).toContain("server.getConfig");
  });

  it("are nudged by Cortex's Sail in the machine's T3 Code, Cortex running no agent itself", async () => {
    const t3 = fakeMachineT3();
    stops.push(() => rmSync(t3.t3Home, { recursive: true, force: true }));
    const pair = await createBoardAndRunner({ boardRole: "cortex", runnerT3Home: t3.t3Home, runner: t3.overrides });
    stops.push(pair.stop);
    const { board, runner, machine } = pair;
    runner.services.settings.update({ t3Token: "tok" });
    const remote = "github.com/acme/app";
    const project = board.services.projects.create({ title: "App", repository: remote });
    await pair.setUpFor({ id: project.id, title: "App", remote, remoteUrl: `https://${remote}` });
    await board.integrations.fleet.check(machine.id);
    const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
    const task = asOwner(() => board.services.tasks.create({ projectId: project.id, title: "Ship it", plan }));
    await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
    // The task's thread, which the machine's T3 Code started.
    const engine = { id: runner.instanceId, name: "engine" };
    const link = board.services.links.add(
      task.id,
      { t3Thread: { environmentId: "env-engine", threadId: "thread-1", machine: engine } },
      "user",
    );
    // The machine knows its T3 Code's environment once it has asked it.
    await runner.integrations.testT3();
    const run = board.services.sail.record({
      automation: "fix_prs",
      candidate: { taskId: task.id, projectId: project.id, dedupeKey: "fix", summary: "Fix PR #7" },
      dryRun: false,
    })!;
    // As Fix PRs starts it, through Cortex's runner, whose own runner only refuses, as on Cortex (withoutComputer).
    const refusing = { start: () => Promise.reject(new Error("Running an agent needs a runner")) };
    const out = await board.integrations.remoteWork.runner(refusing).start({
      run,
      kind: "nudge",
      prompt: "Fix the PR's review threads",
      operation: "prFix",
      options: { runner: "t3" },
      workspace: { branch: "feature" },
    });
    expect(out).toMatchObject({ runner: "t3", threadUrl: link.url });
    const sent = t3.socket.sent.filter((f) => f.tag === "orchestration.dispatchCommand");
    expect(JSON.stringify(sent)).toContain("Fix the PR's review threads");
  });
});

describe("CLI sessions of a task a machine holds", () => {
  it("get their folder from the machine, and are linked on the board with the machine named", async () => {
    const { board, runner, project, task, engine } = await setup();
    const sessionId = "0b9b8f9e-2a43-4c55-9d3a-6f2c1e7d8a90";
    const prepared = await board.integrations.remoteWork.prepareSession(task.id, {
      taskId: task.id,
      harness: "claude-code",
      sessionId,
      label: "Implementing #1",
      workspace: { mode: "current" },
      actor: "user",
    });
    const root = runner.services.workingCopies.checkouts().find((c) => c.boardId === project.id)?.checkout;
    expect(root).toBeTruthy();
    expect(prepared).toMatchObject({ cwd: root, branch: null, machine: { name: "engine" } });
    // The machine keeps no copy of the task (ADR 0042): the link is the board's alone.
    expect(() => runner.services.tasks.summary(task.id)).toThrow("Task not found");

    const link = board.services.tasks.detail(task.id).links.find((l) => l.kind === "agent_session");
    expect(link).toMatchObject({ id: prepared!.linkId, label: "Implementing #1" });
    expect(link?.kind === "agent_session" && link.ref).toEqual({
      harness: "claude-code",
      sessionId,
      cwd: root,
      machine: engine,
    });
  });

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

describe("a CLI session of a project that is a folder on the machine", () => {
  it("opens in the folder itself, with no worktree, even when one was asked for", async () => {
    const pair = await createBoardAndRunner({ boardRole: "cortex" });
    stops.push(pair.stop);
    const { board, runner, machine } = pair;
    const folder = mkdtempSync(join(tmpdir(), "interactive-notes-"));
    stops.push(() => rmSync(folder, { recursive: true, force: true }));
    const notes = asOwner(() => board.services.projects.create({ onMachine: { machineId: machine.id, folder } }));
    const task = asOwner(() =>
      board.services.tasks.create({
        projectId: notes.id,
        title: "Tidy the notes",
        plan: { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] },
      }),
    );
    await board.integrations.fleetSync.handOver(task.id, machine.id, "user");
    // No copy goes there (ADR 0042): the session's request carries the task.
    expect(() => runner.services.tasks.summary(task.id)).toThrow("Task not found");

    const prepared = await board.integrations.remoteWork.prepareSession(task.id, {
      taskId: task.id,
      harness: "claude-code",
      sessionId: "0b9b8f9e-2a43-4c55-9d3a-6f2c1e7d8a91",
      label: "Implementing",
      workspace: { mode: "new_worktree", baseRef: null },
      actor: "user",
    });
    expect(prepared).toMatchObject({
      cwd: folder,
      branch: null,
      machine: { name: "engine" },
    });
    // Linked on Cortex, which has the task: the machine has nothing to link it on.
    const link = board.services.tasks.summary(task.id).links.find((l) => l.id === prepared?.linkId);
    expect(link).toMatchObject({
      kind: "agent_session",
      ref: { cwd: folder, machine: { name: "engine" } },
    });
  });
});

describe("a machine's T3 Code as its status reports it", () => {
  const live = (over: Partial<T3IntegrationStatus> = {}): T3IntegrationStatus => ({
    detected: true,
    origin: "http://127.0.0.1:3773",
    environmentId: "env",
    label: null,
    liveStatus: "ok",
    error: null,
    ...over,
  });

  it("says what is missing before what the token allows", () => {
    expect(machineT3Status(live({ detected: false }), true, "operate").state).toBe("not-running");
    // One that runs but doesn't answer is told apart by its detail, which an older Cortex reads as well.
    const silent = live({ detected: false, liveStatus: "off", error: T3_NOT_ANSWERING });
    expect(machineT3Status(silent, true, "operate")).toEqual({ state: "not-running", detail: T3_NOT_ANSWERING });
    expect(machineT3Status(live(), false, null).state).toBe("not-connected");
    const revoked = "Token expired or revoked. Paste a new pairing link";
    expect(machineT3Status(live({ liveStatus: "error", error: revoked }), true, "operate")).toEqual({
      state: "error",
      detail: revoked,
    });
    // T3 Code not answering for a moment isn't a refused token: no new pairing link is asked for.
    const unreachable = "T3 Code unreachable: fetch failed";
    expect(machineT3Status(live({ liveStatus: "error", error: unreachable }), true, "operate")).toEqual({
      state: "not-running",
      detail: unreachable,
    });
  });

  it("is read-only only when the connection was made from a read-only link", () => {
    expect(machineT3Status(live(), true, "read-only").state).toBe("read-only");
    expect(machineT3Status(live(), true, "operate")).toEqual({ state: "connected", detail: null });
    // A token pasted as it is, or one not polled yet, counts as able to start threads until T3 says otherwise.
    expect(machineT3Status(live(), true, null).state).toBe("connected");
    expect(machineT3Status(live({ liveStatus: "off" }), true, null).state).toBe("connected");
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

  it("says the machine's own refusal", async () => {
    const { board, machine } = await setup();
    const res = await connect(board, machine.id, "t3code://app/pair#token=ABCDABCDABCD");
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("On engine: T3 Code is not running");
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
