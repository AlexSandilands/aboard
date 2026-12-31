import {
  SAIL_START_PLANNED,
  START_GRANT_MS,
  START_GRANT_SLACK_MS,
  StartCheckReply,
  StartGrantReply,
  type StartT3ThreadInput,
  type StartGrantParams,
} from "@repo/contracts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IntegrationOverrides } from "../integrations/deps.ts";
import type { ProcessAnswer } from "./runner/detachedSessions.ts";
import { liveAgent } from "../sail/liveAgent.ts";
import { HAND_BACK_RETRY_MS } from "./cortex/sync.ts";
import { createBoardAndRunner } from "../test/boardAndRunner.ts";
import { asOwner } from "../test/signIn.ts";
import { asRequester } from "../services/requester.ts";

// The start lease (ADR 0048), Cortex's side with a runner: a grant is given for the task's count now, to the machine it
// is placed on, over the connection open now; a machine the task moved from may still start until it answers or its
// last grant runs out, and the machine it moved to is told to wait till then.

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

const PLAN = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };
const GRANT_LASTS_MS = START_GRANT_MS + START_GRANT_SLACK_MS;

async function setup(options: { runner?: IntegrationOverrides; board?: IntegrationOverrides } = {}) {
  const pair = await createBoardAndRunner({ boardRole: "cortex", ...options });
  stops.push(pair.stop);
  const { board, runner, machine, clock } = pair;
  const project = board.services.projects.create({ title: "App", repository: "github.com/acme/app" });
  await pair.setUpFor({
    id: project.id,
    title: "App",
    remote: "github.com/acme/app",
    remoteUrl: "https://github.com/acme/app",
  });
  await board.integrations.fleet.check(machine.id);
  const laptop = await pair.addRunner("laptop");
  const made = asOwner(() => board.services.tasks.create({ projectId: project.id, title: "Build it", plan: PLAN }));
  // laptop has the project's folder too, so a reassign to it isn't refused for that.
  const folder = mkdtempSync(join(tmpdir(), "laptop-app-"));
  stops.push(() => rmSync(folder, { recursive: true, force: true }));
  await laptop.app.services.workingCopies.setCheckout(
    await board.integrations.remoteWork.carried(made.id, laptop.machine.id).then((c) => c.project),
    folder,
  );
  await board.integrations.fleet.check(laptop.machine.id);
  asOwner(() => board.services.tasks.move(made.id, { status: "planned" }, "user"));
  asOwner(() => board.services.approvals.approve(made.id, board.services.tasks.summary(made.id).gate?.version ?? ""));
  await asOwner(() => board.integrations.fleetSync.handOver(made.id, machine.id, "user"));

  /** Asks Cortex for a grant from a machine, over its connection as it is now. */
  const ask = async (app: typeof runner, fence: number, jobId = "job-1"): Promise<StartGrantReply> => {
    const link = app.runner!.cortex();
    if (!link) throw new Error("not connected");
    const params: StartGrantParams = { taskId: made.id, fence, jobId };
    return StartGrantReply.parse(await link.ask("startGrant", params, 5_000));
  };
  const fence = () => board.services.holds.fence(made.id);
  const later = (ms: number) => (clock.now = new Date(clock.now.getTime() + ms));
  return { ...pair, project, task: made, laptop, ask, fence, later };
}

describe("a start grant from Cortex (ADR 0048)", () => {
  it("is given for the task's count now to the machine holding it, and refused at an older count", async () => {
    const { runner, laptop, ask, fence } = await setup();
    const now = fence();
    expect(await ask(runner, now)).toEqual({ granted: true });
    // Sent before the last placement: refused, and not "for now".
    const old = await ask(runner, now - 1);
    expect(old).toMatchObject({ granted: false, retryAt: null });
    expect(old.granted || old.refusal).toContain("after this was sent");
    // Not the machine holding it.
    const other = await ask(laptop.app, now);
    expect(other).toMatchObject({ granted: false, retryAt: null });
    expect(other.granted || other.refusal).toContain("held by engine");
  });

  it("after a reassign, refuses the old holder's renewal and makes the new one wait until the old grant runs out", async () => {
    const { board, runner, laptop, task, ask, fence, link, later, clock } = await setup();
    const sent = fence();
    expect(await ask(runner, sent)).toEqual({ granted: true });
    const grantedAt = clock.now.getTime();
    // engine can't be reached, so it can't be told; laptop gets the task.
    await link(false);
    await asOwner(() => board.integrations.fleetSync.reassign(task.id, laptop.machine.id, "user"));
    const moved = fence();
    expect(moved).toBeGreaterThan(sent);

    // laptop may not start while engine may still start under the grant it has.
    const waiting = await ask(laptop.app, moved);
    expect(waiting).toMatchObject({ granted: false, retryAt: new Date(grantedAt + GRANT_LASTS_MS).toISOString() });
    expect(waiting.granted || waiting.refusal).toContain("once engine has let it go");
    // And the task says so, until when.
    expect(board.services.tasks.summary(task.id).moving).toEqual({
      fromName: "engine",
      until: new Date(grantedAt + GRANT_LASTS_MS).toISOString(),
    });

    // The grant ran out: laptop may start.
    later(grantedAt + GRANT_LASTS_MS - clock.now.getTime());
    expect(await ask(laptop.app, moved)).toEqual({ granted: true });
  });

  it("lets the new holder start once the old one has answered its give-up, before its grant runs out", async () => {
    const { board, runner, machine, laptop, task, ask, fence, link, sync } = await setup();
    expect(await ask(runner, fence())).toEqual({ granted: true });
    await link(false);
    await asOwner(() => board.integrations.fleetSync.reassign(task.id, laptop.machine.id, "user"));
    const moved = fence();
    expect(await ask(laptop.app, moved)).toMatchObject({ granted: false });

    // engine is back: its first word on the new connection is what it lost, and it answers.
    await link(true);
    await sync();
    await board.integrations.fleetSync.handBackFinished(machine.id);
    // Its give-up isn't waited for there: it stops what it had first.
    await expect.poll(() => board.services.holds.toGiveUp(machine.id), { timeout: 10_000 }).toEqual([]);
    expect(board.services.tasks.summary(task.id).moving).toBeNull();
    expect(await ask(laptop.app, moved)).toEqual({ granted: true });
    // And engine's renewal at the count it was sent is refused for good.
    expect(await ask(runner, moved - 1)).toMatchObject({ granted: false, retryAt: null });
  });

  it("counts a thread on the machine it left as at work until that machine answers, though Cortex shows it idle", async () => {
    const { board, runner, machine, laptop, task, link, sync } = await setup();
    const thread = board.services.links.add(
      task.id,
      {
        t3Thread: { environmentId: "env-engine", threadId: "th-1", machine: { id: runner.instanceId, name: "engine" } },
      },
      "sail",
    );
    board.services.links.setSnapshot(thread.id, { title: "Build it", status: "working" });
    // engine goes offline with its thread working, and the task goes to laptop, back in Planned.
    await link(false);
    await asOwner(() => board.integrations.fleetSync.reassign(task.id, laptop.machine.id, "user"));
    expect(board.services.tasks.summary(task.id)).toMatchObject({
      status: "planned",
      links: expect.arrayContaining([
        expect.objectContaining({ id: thread.id, snapshot: expect.objectContaining({ status: "idle" }) }),
      ]),
    });
    expect(liveAgent(board.services, task.id)).toContain("engine hasn't answered since the task left it");

    // engine is back and answers its give-up, having stopped the thread: its silence no longer counts. (What the thread
    // says from then on is the usual rule's; this fixture's Cortex clock is behind the one links are made by.)
    await link(true);
    await sync();
    await board.integrations.fleetSync.handBackFinished(machine.id);
    await expect.poll(() => board.services.holds.toGiveUp(machine.id), { timeout: 10_000 }).toEqual([]);
    expect(liveAgent(board.services, task.id) ?? "").not.toContain("hasn't answered");
  });

  it("tells a machine that comes back what it lost before anything it had may start (Astra's reconnect)", async () => {
    const { board, runner, laptop, task, ask, fence, link } = await setup();
    const sent = fence();
    expect(await ask(runner, sent)).toEqual({ granted: true });
    await link(false);
    await asOwner(() => board.integrations.fleetSync.reassign(task.id, laptop.machine.id, "user"));
    expect(runner.services.holds.revoked(task.id, sent)).toBe(false);

    // The welcome is followed by the losses it is owed, before Cortex grants anything over that connection.
    await link(true);
    await expect.poll(() => runner.services.holds.revoked(task.id, sent)).toBe(true);
    // The job it had, asked again over the new connection, is refused: the count moved on.
    const again = await ask(runner, sent);
    expect(again).toMatchObject({ granted: false, retryAt: null });
  });

  it("tells a machine that comes back of a stop that didn't reach it, though it still holds the task", async () => {
    const { board, runner, task, fence, link } = await setup();
    const sent = fence();
    await link(false);
    // The stop can't reach engine, which holds the task still.
    await board.integrations.stopTask(task.id, "the user stopped it").catch(() => null);
    const stopped = board.services.holds.stoppedFence(task.id);
    expect(stopped).toBeGreaterThan(sent);
    expect(runner.services.holds.revoked(task.id, sent)).toBe(false);

    // Its count comes with what engine is owed as it connects, before anything is granted over that connection.
    await link(true);
    await expect.poll(() => runner.services.holds.revoked(task.id, sent)).toBe(true);
    // What Cortex sends it after the stop isn't refused.
    expect(runner.services.holds.revoked(task.id, stopped)).toBe(false);
  });

  it("holds a start the user asks for on the machine a task moved to, as a grant would, while the old one may start", async () => {
    const { board, runner, laptop, task, ask, fence, link, later, clock } = await setup();
    expect(await ask(runner, fence())).toEqual({ granted: true });
    const grantedAt = clock.now.getTime();
    await link(false);
    await asOwner(() => board.integrations.fleetSync.reassign(task.id, laptop.machine.id, "user"));
    // A message into a thread there, which starts a turn, asks no grant: Cortex holds it back instead.
    const message = { op: "message", taskId: task.id, linkId: "link-1", text: "Go on", commandId: "c-1" } as const;
    await expect(board.integrations.remoteWork.t3(task.id, message)).rejects.toThrow(
      "is moving to laptop once engine has let it go",
    );
    // Once engine's grant has run out, it goes on to laptop (which has no such thread to answer with).
    later(grantedAt + GRANT_LASTS_MS - clock.now.getTime());
    const after = await board.integrations.remoteWork.t3(task.id, message)!.catch((error: unknown) => error);
    expect(String(after)).not.toContain("is moving");
  });

  it("holds a session reopened on the machine a task moved to while the old one may start", async () => {
    const { board, runner, laptop, task, ask, fence, link } = await setup();
    expect(await ask(runner, fence())).toEqual({ granted: true });
    await link(false);
    await asOwner(() => board.integrations.fleetSync.reassign(task.id, laptop.machine.id, "user"));
    // Reopening an ended session there starts its CLI again: it waits as a new one would.
    await expect(board.integrations.remoteWork.openSession(task.id, "link-1")).rejects.toThrow(
      "is moving to laptop once engine has let it go",
    );
  });

  it("asks a grant for a start the user asks for on the holder, so a move of the task waits for it", async () => {
    const { board, machine, laptop, task, ask, fence, link } = await setup();
    expect(board.services.holds.grantedAt(task.id, machine.id)).toBeNull();
    const message = { op: "message", taskId: task.id, linkId: "link-1", text: "Go on", commandId: "c-1" } as const;
    // engine has no such thread; it asked for its grant before it looked.
    await expect(board.integrations.remoteWork.t3(task.id, message)).rejects.toThrow(
      "That thread isn't linked to this task",
    );
    expect(board.services.holds.grantedAt(task.id, machine.id)).not.toBeNull();
    await link(false);
    await asOwner(() => board.integrations.fleetSync.reassign(task.id, laptop.machine.id, "user"));
    expect(await ask(laptop.app, fence())).toMatchObject({ granted: false });
  });

  it("refuses on the machine a start the user asked for at a count since overtaken, before T3 Code hears of it", async () => {
    const { board, runner, machine, task, fence } = await setup();
    const sent = fence();
    const carried = await board.integrations.remoteWork.carried(task.id, machine.id);
    // The task is stopped before the message arrives: engine keeps the stop's count.
    await board.integrations.stopTask(task.id, "the user stopped it");
    expect(runner.services.holds.revoked(task.id, sent)).toBe(true);
    const late = { op: "message", taskId: task.id, linkId: "link-1", text: "Go on", commandId: "c-1", carried };
    await expect(runner.integrations.runnerHost.interactive.t3({ ...late, fence: sent })).rejects.toThrow(
      "Not started: its task was taken from engine or stopped after this was sent",
    );
    // Without a count (one that starts nothing) it goes on to T3 Code, which has no such thread.
    const after = await runner.integrations.runnerHost.interactive.t3(late).catch((error: unknown) => error);
    expect(String(after)).not.toContain("Not started");
  });

  it("tells a machine that comes back of a stop that didn't reach it, though the run it was for has ended", async () => {
    const { board, runner, machine, project, link } = await setup();
    // A task nobody holds, with a Sail run sent to engine.
    const other = asOwner(() => board.services.tasks.create({ projectId: project.id, title: "Tidy up", plan: PLAN }));
    const sent = board.services.holds.fence(other.id);
    const run = board.services.sail.start(
      board.services.sail.record({
        automation: SAIL_START_PLANNED,
        candidate: {
          dedupeKey: `start:${other.id}`,
          summary: "Start planned",
          taskId: other.id,
          projectId: project.id,
        },
        dryRun: false,
      })!.id,
    );
    board.services.sail.ranOn(run.id, machine.id);
    await link(false);
    // The stop can't reach engine, and the run ends here before engine is back.
    await board.integrations.stopTask(other.id, "the user stopped it").catch(() => null);
    board.services.sail.finish(run.id, { status: "failed", error: "Stopped" });
    expect(board.services.holds.stoppedFence(other.id)).toBeGreaterThan(sent);
    expect(board.services.holds.owedStops(machine.id)).toEqual([
      { taskId: other.id, below: board.services.holds.stoppedFence(other.id) },
    ]);

    await link(true);
    await expect.poll(() => runner.services.holds.revoked(other.id, sent)).toBe(true);
    // Kept there: no longer owed.
    await expect.poll(() => board.services.holds.owedStops(machine.id)).toEqual([]);
  });

  it("sends a start the user asks for with the count from when it was asked, though it is stopped while its images go", async () => {
    const { board, task, net } = await setup();
    const image = board.services.attachments.upload({
      taskId: null,
      filename: "bug.png",
      mime: "image/png",
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    });
    let arrived!: () => void;
    const imageArrived = new Promise<void>((resolve) => (arrived = resolve));
    let letGo!: () => void;
    const held = new Promise<void>((resolve) => (letGo = resolve));
    net.arriving = async (path) => {
      if (!path.startsWith("/fleet/attachments/")) return;
      arrived();
      await held;
    };
    const input: StartT3ThreadInput = {
      prompt: "Do the work",
      modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5", options: [] },
      runtimeMode: "full-access",
      workspace: { mode: "current" },
      attachmentIds: [image.id],
    };
    const started = asOwner(() => board.integrations.startT3Thread(task.id, input, "user"));
    const outcome = started.then(
      () => "started",
      (error: unknown) => String(error),
    );
    await imageArrived;
    // Stopped while the image is on its way: the start that follows it was asked before the stop.
    await board.integrations.stopTask(task.id, "the user stopped it");
    letGo();
    expect(await outcome).toMatch(/Not started: #\d+ was stopped/);
  });

  it("keeps a task a start the user asked for is still under way for from being cleaned up and handed back", async () => {
    const { board, runner, machine, task, later } = await setup();
    const fleetSync = board.integrations.fleetSync;
    const realAsk = fleetSync.ask.bind(fleetSync);
    let letGo!: () => void;
    const held = new Promise<void>((resolve) => (letGo = resolve));
    let granted!: () => void;
    const grantGiven = new Promise<void>((resolve) => (granted = resolve));
    // The grant is given, and its answer is slow to reach engine: the start is under way there meanwhile.
    vi.spyOn(fleetSync, "ask").mockImplementation(async (...args) => {
      const answer = await realAsk(...args);
      if (args[1] === "startGrant") {
        granted();
        await held;
      }
      return answer;
    });
    const message = { op: "message", taskId: task.id, linkId: "link-1", text: "Go on", commandId: "c-1" } as const;
    const sent = board.integrations.remoteWork.t3(task.id, message)!.catch((error: unknown) => String(error));
    await grantGiven;
    asOwner(() => board.services.tasks.move(task.id, { status: "done" }, "user"));
    await board.integrations.fleetSync.handBackFinished(machine.id);
    // engine refused to clean it up: its grant, which may still be used, holds the task's next start back.
    expect(board.services.holds.get(task.id)).toMatchObject({ machineId: machine.id });
    expect(board.services.holds.grantedAt(task.id, machine.id)).not.toBeNull();

    letGo();
    expect(await sent).toContain("That thread isn't linked to this task");
    expect(runner.integrations.runnerHost.interactive.startingFor(task.id)).toBe(false);
    // Over: the next pass, once a refused hand-back may be tried again, hands it back.
    later(HAND_BACK_RETRY_MS);
    await board.integrations.fleetSync.handBackFinished(machine.id);
    expect(board.services.holds.get(task.id)).toBeNull();
  });

  it("removes the worktree it made for a CLI session the lease refuses as tmux is about to start it", async () => {
    let onTmuxAsked: (() => Promise<void>) | null = null;
    const ran: string[][] = [];
    const run = async (file: string, args: readonly string[]): Promise<ProcessAnswer> => {
      ran.push([file, ...args]);
      if (file === "sh") return { code: 0, stdout: "tmux\t/usr/bin/tmux\nclaude\t/usr/bin/claude", stderr: "" };
      if (args[0] === "has-session") {
        const asked = onTmuxAsked;
        onTmuxAsked = null;
        await asked?.();
        return { code: 1, stdout: "", stderr: "no session" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const { board, runner, project, task } = await setup({
      runner: { detachedSessions: { platform: "linux", run } },
    });
    const root = runner.services.workingCopies.checkouts().find((c) => c.boardId === project.id)!.checkout!;
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "start");
    // The task is stopped once the worktree is made, as tmux is asked about the session.
    onTmuxAsked = async () => {
      await board.integrations.stopTask(task.id, "the user stopped it");
    };
    const prepared = board.integrations.remoteWork.prepareSession(task.id, {
      taskId: task.id,
      harness: "claude-code",
      sessionId: "0b9b8f9e-2a43-4c55-9d3a-6f2c1e7d8a92",
      label: "Implementing",
      tmux: "session-refused",
      workspace: { mode: "new_worktree", baseRef: null },
      actor: "user",
      start: { model: null, effort: null, permissions: "default", prompt: "Do the work" },
    })!;
    await expect(prepared).rejects.toThrow(
      "Not started: its task was taken from engine or stopped after this was sent",
    );
    expect(ran.some((args) => args.includes("new-session"))).toBe(false);
    // Neither the worktree nor its branch is left.
    expect(git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
    expect(git("branch", "--list").trim()).toBe("* main");
  });

  it("keeps a grant it gave while the wall clock jumps forward, until it has run out on the monotonic clock too", async () => {
    let steady = 0;
    const { board, runner, laptop, task, ask, fence, link, later } = await setup({ board: { mono: () => steady } });
    expect(await ask(runner, fence())).toEqual({ granted: true });
    await link(false);
    await asOwner(() => board.integrations.fleetSync.reassign(task.id, laptop.machine.id, "user"));
    // Cortex's wall clock jumps three minutes; engine's clocks, and the time that passed, say seconds.
    later(3 * 60_000);
    steady += 5_000;
    const waiting = await ask(laptop.app, fence());
    expect(waiting).toMatchObject({ granted: false });
    expect(waiting.granted ? null : waiting.retryAt).not.toBeNull();
    steady += GRANT_LASTS_MS;
    expect(await ask(laptop.app, fence())).toEqual({ granted: true });
  });

  it("catches a start the user asks for up with the count the machine refuses below, as after a board restored", async () => {
    const { board, runner, task, fence } = await setup();
    // The machine keeps a higher count than the board's: the board file was restored from before it.
    const floor = fence() + 5;
    runner.services.holds.revoke(task.id, floor);
    const message = { op: "message", taskId: task.id, linkId: "link-1", text: "Go on", commandId: "c-1" } as const;
    // Sent at the caught-up count, it gets as far as the machine's T3 Code, which has no such thread.
    await expect(board.integrations.remoteWork.t3(task.id, message)).rejects.toThrow(
      "That thread isn't linked to this task",
    );
    expect(fence()).toBe(floor);
  });

  it("answers nothing over a connection that isn't the machine's live one, or that hasn't been told its losses yet", async () => {
    const { board, machine, task, fence } = await setup();
    const params: StartGrantParams = { taskId: task.id, fence: fence(), jobId: "job-1" };
    const over = (live: boolean, revoked: boolean) => ({ epoch: 3, live: () => live, revoked: () => revoked });
    const asked = async (live: boolean, revoked: boolean) =>
      StartGrantReply.parse(
        await board.integrations.fleetSync.ask(machine.id, "startGrant", params, over(live, revoked)),
      );
    expect(await asked(false, true)).toMatchObject({ granted: false, retryAt: null });
    // Told its losses soon: asked again then.
    const telling = await asked(true, false);
    expect(telling).toMatchObject({ granted: false });
    expect(telling.granted ? null : telling.retryAt).not.toBeNull();
    expect(await asked(true, true)).toEqual({ granted: true });
  });

  it("keeps a removed machine's grant, so the task handed to another waits until it runs out", async () => {
    const { board, runner, machine, laptop, task, ask, fence, later, clock } = await setup();
    expect(await ask(runner, fence())).toEqual({ granted: true });
    const grantedAt = clock.now.getTime();
    const device = board.services.fleet.get(machine.id).routes.find((r) => r.kind === "socket")?.deviceId;
    expect(device && board.services.devices.active(device)).toBe(true);
    // Its credential goes at once; the grant it was given stays on the board's record.
    await board.integrations.fleet.remove(machine.id);
    expect(board.services.devices.active(device!)).toBe(false);
    await asOwner(() => board.integrations.fleetSync.handOver(task.id, laptop.machine.id, "user"));
    const waiting = await ask(laptop.app, fence());
    expect(waiting).toMatchObject({ granted: false, retryAt: new Date(grantedAt + GRANT_LASTS_MS).toISOString() });
    later(grantedAt + GRANT_LASTS_MS - clock.now.getTime());
    expect(await ask(laptop.app, fence())).toEqual({ granted: true });
  });

  it("holds back a start of a task nobody holds while a removed machine's grant at its count may still be used", async () => {
    const { board, machine, laptop, project, later, clock } = await setup();
    const other = asOwner(() => board.services.tasks.create({ projectId: project.id, title: "Tidy up", plan: PLAN }));
    const count = board.services.holds.fence(other.id);
    expect(board.services.holds.grantStart(other.id, machine.id, count)).toEqual({ granted: true });
    const grantedAt = clock.now.getTime();
    await board.integrations.fleet.remove(machine.id);
    // Nothing moved its count, as nobody held it: the next job of it, on laptop, goes at the same one.
    expect(board.services.holds.fence(other.id)).toBe(count);
    expect(board.services.holds.grantStart(other.id, laptop.machine.id, count)).toMatchObject({
      granted: false,
      retryAt: new Date(grantedAt + GRANT_LASTS_MS).toISOString(),
    });
    expect(board.services.tasks.summary(other.id).moving).not.toBeNull();
    later(grantedAt + GRANT_LASTS_MS - clock.now.getTime());
    expect(board.services.holds.grantStart(other.id, laptop.machine.id, count)).toEqual({ granted: true });
  });

  it("waits for nothing once the machine has handed the finished task back itself", async () => {
    const { board, runner, machine, laptop, task, ask, fence } = await setup();
    expect(await ask(runner, fence())).toEqual({ granted: true });
    asOwner(() => board.services.tasks.move(task.id, { status: "done" }, "user"));
    await board.integrations.fleetSync.handBackFinished(machine.id);
    expect(board.services.holds.get(task.id)).toBeNull();
    // engine cleaned it up, which it refuses while a job of the task is there: its grant was for one that is over.
    expect(board.services.tasks.summary(task.id).moving).toBeNull();
    await asOwner(() => board.integrations.fleetSync.handOver(task.id, laptop.machine.id, "user"));
    expect(await ask(laptop.app, fence())).toEqual({ granted: true });
    expect(board.services.holds.grantedAt(task.id, machine.id)).toBeNull();
  });

  it("keeps a grant given after the machine was asked to clean up, which may be a job that came since", async () => {
    const { board, runner, machine, task, ask, fence, later } = await setup();
    expect(await ask(runner, fence())).toEqual({ granted: true });
    const asked = board.services.holds.grantedAt(task.id, machine.id);
    later(1_000);
    expect(await ask(runner, fence(), "job-2")).toEqual({ granted: true });
    board.services.holds.cleanedUp(task.id, machine.id, asked);
    expect(board.services.holds.grantedAt(task.id, machine.id)).not.toBe(asked);
    expect(board.services.holds.grantedAt(task.id, machine.id)).not.toBeNull();
  });

  it("makes a start elsewhere after a forced take-back wait as a reassign does", async () => {
    const { board, runner, machine, laptop, task, ask, fence, link, later, clock } = await setup();
    expect(await ask(runner, fence())).toEqual({ granted: true });
    const grantedAt = clock.now.getTime();
    await link(false);
    board.services.disconnects.disconnected(machine.id);
    await asOwner(() => board.integrations.fleetSync.release(task.id, { force: true }, "user"));
    expect(board.services.holds.get(task.id)).toBeNull();
    // Held by nobody now, and run on laptop next: it waits for engine all the same.
    expect(await ask(laptop.app, fence())).toMatchObject({ granted: false });
    later(grantedAt + GRANT_LASTS_MS - clock.now.getTime());
    expect(await ask(laptop.app, fence())).toEqual({ granted: true });
  });
});

describe("Start planned's last check before a machine launches (startCheck)", () => {
  async function startOn() {
    const t = await setup();
    const { board, machine, task } = t;
    asOwner(() => board.services.sail.setScope("board", null, SAIL_START_PLANNED, { mode: "on" }));
    asOwner(() => board.services.tasks.update(task.id, { sail: true }, "user"));
    const run = board.services.sail.start(
      board.services.sail.record({
        automation: SAIL_START_PLANNED,
        candidate: {
          dedupeKey: `start:${task.id}`,
          summary: "Start planned",
          taskId: task.id,
          projectId: task.projectId,
        },
        dryRun: false,
      })!.id,
    );
    board.services.sail.ranOn(run.id, machine.id);
    const check = async (machineId = machine.id) =>
      StartCheckReply.parse(
        await board.integrations.fleetSync.ask(
          machineId,
          "startCheck",
          { runId: run.id },
          {
            epoch: 1,
            live: () => true,
            revoked: () => true,
          },
        ),
      );
    return { ...t, run, check };
  }

  it("refuses once Sail is paused, in Preview, or Start planned is off for the task", async () => {
    const { board, check } = await startOn();
    expect(await check()).toEqual({ refusal: null });
    asOwner(() => board.services.sail.setPaused(true));
    expect(await check()).toEqual({ refusal: "Sail is paused" });
    asOwner(() => board.services.sail.setPaused(false));
    asOwner(() => board.services.sail.setScope("board", null, SAIL_START_PLANNED, { mode: "preview" }));
    expect((await check()).refusal).toContain("Preview");
    asOwner(() => board.services.sail.setScope("board", null, SAIL_START_PLANNED, { mode: "off" }));
    expect((await check()).refusal).toContain("off");
  });

  it("refuses on the machine the task was moved from, though the run still names it", async () => {
    const { board, laptop, task, link, check } = await startOn();
    // engine can't be told: its give-up is owed, and the run still says it ran there.
    await link(false);
    await asOwner(() => board.integrations.fleetSync.reassign(task.id, laptop.machine.id, "user"));
    expect((await check()).refusal).toBe("its task was moved to laptop");
  });

  it("refuses on the machine the task was taken from by force", async () => {
    const { board, machine, task, link, check } = await startOn();
    await link(false);
    board.services.disconnects.disconnected(machine.id);
    await asOwner(() => board.integrations.fleetSync.release(task.id, { force: true }, "user"));
    expect((await check()).refusal).toBe("its task was taken from this machine");
  });

  it("says when it is an agent of the task's at work, which gives Start planned's entry back", async () => {
    const { board, task, check } = await startOn();
    board.services.links.add(task.id, { t3Thread: { threadId: "thread-1" } } as never, "claude");
    const reply = await check();
    expect(reply.refusal).toContain("may still be at work");
    expect(reply.liveAgent).toBe(true);
  });

  it("says when the task itself can't be started just then, which gives the entry back too, but not for a switch", async () => {
    const { board, task, check } = await startOn();
    asRequester({ kind: "client", id: "non-owner", name: "agent" }, () =>
      board.services.tasks.update(task.id, { planContext: "Another way" }, "agent"),
    );
    expect(await check()).toEqual({ refusal: "it needs approval", liveAgent: true });
    asOwner(() => board.services.sail.setPaused(true));
    expect(await check()).toEqual({ refusal: "Sail is paused" });
  });
});
