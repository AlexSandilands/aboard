import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../test/boardAndRunner.ts";
import { removeFolder } from "../test/removeFolder.ts";
import { asOwner } from "../test/signIn.ts";
import { SERVER_WAIT } from "../test/timeouts.ts";
import type { HeadlessJob, HeadlessReview } from "../integrations/agents/headlessReview.ts";
import { reviewOnMachine } from "./cortex/reviewOnMachine.ts";

const stops: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  // Newest first: a pair of servers lets go of the folders made before it.
  for (const stop of stops.splice(0).toReversed()) await stop();
});

const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };

/** A task in Review on "engine", whose agent's session ran in `folder` there, and its review as the board sends it. */
async function inReview(runHeadless: (job: HeadlessJob) => Promise<HeadlessReview>) {
  const folder = mkdtempSync(join(tmpdir(), "review-"));
  stops.push(() => removeFolder(folder));
  const pair = await createBoardAndRunner({ runner: { log: { info() {}, warn() {} }, runHeadless } });
  stops.push(pair.stop);
  const { board, runner, machine } = pair;
  const s = board.services;
  const project = asOwner(() => s.projects.create({ title: "Notes", onMachine: { machineId: machine.id, folder } }));
  const task = asOwner(() => s.tasks.create({ projectId: project.id, title: "Edit", plan, sail: true }));
  const handOver = () => asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
  await handOver();
  const on = { id: runner.instanceId, name: "engine" };
  s.links.add(
    task.id,
    { agentSession: { harness: "claude-code", sessionId: randomUUID(), cwd: folder, machine: on } },
    "claude",
  );
  s.tasks.move(task.id, { status: "review" }, "user");
  const review = (id: string) =>
    reviewOnMachine(board.integrations.remoteWork)(
      machine.id,
      s.tasks.summary(task.id),
      { provider: "claude-code", model: null, effort: null, prompt: "Review" },
      { id, images: [] },
    );
  return { ...pair, task, folder, handOver, review };
}

const CLEAN: HeadlessReview = { summary: "Clean", findings: [], costUsd: 0.1, usage: [] };

describe("a board review of a task on a machine", () => {
  it("ends its reviewer when the task is stopped", async () => {
    let active = false;
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => (finish = resolve));
    stops.push(() => finish());
    // The reviewer's CLI as a fake: it runs until it is done or its signal ends it, as the real one's process does.
    const { board, runner, task, review } = await inReview(async (job) => {
      active = true;
      try {
        await new Promise<void>((resolve, reject) => {
          void finished.then(resolve);
          job.signal?.addEventListener("abort", () => reject(new Error("ended")), { once: true });
        });
        return CLEAN;
      } finally {
        active = false;
      }
    });
    review("round1").catch(() => {});
    await vi.waitFor(() => expect(active).toBe(true), SERVER_WAIT);
    expect(runner.integrations.runnerHost.jobs.runningFor(task.id)).toBe(true);
    // An agent at work there, though it is no run of the machine's.
    expect(runner.integrations.runnerHost.machineInFlight().agents).toBe(1);
    const stopped = await board.integrations.stopTask(task.id, "requested");
    expect(stopped.stopped).toEqual(["a review"]);
    // Ended, not left to run on in the task's worktree once the job is given up on.
    expect(active).toBe(false);
  });

  it("says which commit it read, unless the worktree held something uncommitted or moved meanwhile", async () => {
    let during = (): void => {};
    const { folder, review } = await inReview(() => {
      during();
      return Promise.resolve({ ...CLEAN, costUsd: null });
    });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: folder, encoding: "utf8" }).trim();
    const commit = (name: string) => {
      writeFileSync(join(folder, name), name);
      git("add", ".");
      git("-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-qm", name);
      return git("rev-parse", "HEAD");
    };
    git("init", "-q");
    const head = commit("a.txt");
    expect((await review("round1")).headSha).toBe(head);
    during = () => void commit("b.txt");
    expect((await review("round2")).headSha).toBeNull();
    during = () => {};
    writeFileSync(join(folder, "a.txt"), "edited");
    expect((await review("round3")).headSha).toBeNull();
  });

  it("neither starts nor answers once its task was stopped or taken back, wherever it was by then", async () => {
    let started = 0;
    let during = (): void => {};
    const { board, machine, net, task, link, handOver, review } = await inReview(() => {
      started++;
      during();
      return Promise.resolve(CLEAN);
    });
    const s = board.services;
    const stop = () => board.integrations.stopTask(task.id, "requested").catch(() => null);
    const outcomeOf = (id: string) =>
      review(id).then(
        () => "reviewed",
        (error: unknown) => String(error),
      );
    /** Sends a review whose request to `path` is held on its way until `meanwhile` is done. */
    const heldAt = async (path: string, id: string, meanwhile: () => Promise<unknown>) => {
      let open!: () => void;
      const late = new Promise<void>((resolve) => (open = resolve));
      let held = false;
      net.arriving = async (asked) => {
        if (asked !== path || held) return;
        held = true;
        await late;
      };
      const outcome = outcomeOf(id);
      await vi.waitFor(() => expect(held, `${path} was asked`).toBe(true), SERVER_WAIT);
      await meanwhile();
      open();
      return outcome;
    };

    // Taken back while the board reads what the machine refuses, which it does before the first review.
    const takenBack = await heldAt("/fleet/fences", "taken-back", async () => {
      await asOwner(() => board.integrations.fleetSync.pullBack(task.id, {}, "user"));
      await vi.waitFor(() => expect(s.holds.toGiveUp(machine.id)).toEqual([]), SERVER_WAIT);
    });
    expect([takenBack, started]).toEqual([expect.stringContaining("Error"), 0]);

    // Stopped while its job is on its way.
    await handOver();
    const onItsWay = await heldAt("/fleet/jobs", "on-its-way", stop);
    expect([onItsWay, started]).toEqual([expect.stringContaining("Error"), 0]);

    // Stopped while the machine is away, which it is tried again for until it answers.
    const jobs = () => net.sent.filter((r) => r.path === "/fleet/jobs").length;
    const before = jobs();
    await link(false);
    const away = outcomeOf("away");
    await new Promise((resolve) => setTimeout(resolve, 50));
    await stop();
    await link(true);
    expect([await away, started, jobs() - before]).toEqual([expect.stringContaining("Error"), 0, 0]);

    // Stopped as the reviewer finishes: nothing is left on the machine for the stop to end.
    during = () => void s.holds.stopped(task.id);
    expect([await outcomeOf("finished"), started]).toEqual([expect.stringMatching(/was stopped/), 1]);
  });
});
