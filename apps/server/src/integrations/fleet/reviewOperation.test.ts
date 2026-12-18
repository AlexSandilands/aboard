import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { asOwner } from "../../test/signIn.ts";
import type { HeadlessJob } from "../headlessReview.ts";
import { reviewOnMachine } from "./reviewOperation.ts";

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

const plan = { phases: [{ title: "Build", steps: [{ title: "Write it" }] }] };

describe("a board review of a task on a machine", () => {
  it("ends its reviewer when the task is stopped", async () => {
    const folder = mkdtempSync(join(tmpdir(), "review-stop-"));
    stops.push(() => rmSync(folder, { recursive: true, force: true }));
    let active = false;
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => (finish = resolve));
    stops.push(() => finish());
    // The reviewer's CLI as a fake: it runs until it is done or its signal ends it, as the real one's process does.
    const runHeadless = async (job: HeadlessJob) => {
      active = true;
      try {
        await new Promise<void>((resolve, reject) => {
          void finished.then(resolve);
          job.signal?.addEventListener("abort", () => reject(new Error("ended")), { once: true });
        });
        return { summary: "Clean", findings: [], costUsd: 0.1, usage: [] };
      } finally {
        active = false;
      }
    };
    const pair = await createBoardAndRunner({ runner: { log: { info() {}, warn() {} }, runHeadless } });
    stops.push(pair.stop);
    const { board, runner, machine } = pair;
    const s = board.services;
    const project = asOwner(() => s.projects.create({ title: "Notes", onMachine: { machineId: machine.id, folder } }));
    const task = asOwner(() => s.tasks.create({ projectId: project.id, title: "Edit", plan, sail: true }));
    await asOwner(() => board.integrations.fleetSync.handOver(task.id, machine.id, "user"));
    s.links.add(
      task.id,
      {
        agentSession: {
          harness: "claude-code",
          sessionId: randomUUID(),
          cwd: folder,
          machine: { id: runner.instanceId, name: "engine" },
        },
      },
      "claude",
    );
    s.tasks.move(task.id, { status: "review" }, "user");
    const review = reviewOnMachine(board.integrations.remoteWork)(
      machine.id,
      s.tasks.summary(task.id),
      { provider: "claude-code", budgetUsd: 1, model: null, effort: null, prompt: "Review" },
      { id: "round1", images: [] },
    );
    review.catch(() => {});
    await vi.waitFor(() => expect(active).toBe(true));
    expect(runner.integrations.runnerHost.jobs.runningFor(task.id)).toBe(true);
    const stopped = await board.integrations.stopTask(task.id, "requested");
    expect(stopped.stopped).toEqual(["a review"]);
    // Ended, not left to run on in the task's worktree once the job is given up on.
    expect(active).toBe(false);
  });
});
