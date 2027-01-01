import { describe, expect, it } from "vitest";
import { createMachineJobs, type JobHandler } from "./jobs.ts";

const request = (id: string, kind = "run") => ({ id, kind, taskId: "task-1", params: {} });

/** A job that goes on until the test ends it. */
function held() {
  let finish!: (value: unknown) => void;
  let fail!: (error: unknown) => void;
  const done = new Promise<unknown>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  const updates: Array<(patch: Record<string, unknown>) => void> = [];
  const handler: JobHandler = (_request, update) => {
    updates.push(update);
    return done;
  };
  return { handler, finish, fail, update: (patch: Record<string, unknown>) => updates[0]!(patch) };
}

describe("a runner's jobs", () => {
  it("starts a job once, however often its request arrives", async () => {
    const jobs = createMachineJobs();
    let started = 0;
    const job = held();
    const handler: JobHandler = (r, update, signal) => {
      started += 1;
      return job.handler(r, update, signal);
    };
    expect(jobs.start(request("a"), handler)).toMatchObject({ id: "a", state: "running", updates: [] });
    // The answer was lost and the board asked again.
    expect(jobs.start(request("a"), handler).state).toBe("running");
    await Promise.resolve();
    await Promise.resolve();
    expect(started).toBe(1);
    job.finish({ result: "Done" });
    expect(await jobs.read("a", 0, 1_000)).toMatchObject({ state: "done", result: { result: "Done" } });
  });

  it("stops a task's commands and scripts, not its runs or another task's", async () => {
    const jobs = createMachineJobs();
    const signals: Record<string, AbortSignal> = {};
    const handler: JobHandler = (r, _update, signal) => {
      signals[r.id] = signal;
      return new Promise(() => {});
    };
    jobs.start(request("shell", "shell"), handler);
    jobs.start(request("run"), handler);
    jobs.start({ ...request("other", "shell"), taskId: "task-2" }, handler);
    await Promise.resolve();
    await Promise.resolve();
    expect(jobs.stopFor("task-1", "the task moved away")).toEqual(["shell"]);
    expect(Object.entries(signals).map(([id, signal]) => [id, signal.aborted])).toEqual([
      ["shell", true],
      ["run", false],
      ["other", false],
    ]);
  });

  it("keeps a running job when told to forget it, and drops a finished one then or after six hours", async () => {
    let now = 0;
    const jobs = createMachineJobs({ now: () => now });
    const going = held();
    jobs.start(request("going"), going.handler);
    jobs.start(request("ended"), () => Promise.resolve("ok"));
    jobs.start(request("old"), () => Promise.resolve("ok"));
    await jobs.read("ended", 0, 1_000);
    await jobs.read("old", 0, 1_000);

    jobs.forget("going");
    jobs.forget("ended");
    expect((await jobs.read("going", 0, 0)).state).toBe("running");
    expect((await jobs.read("ended", 0, 0)).state).toBe("unknown");

    now = 7 * 60 * 60_000;
    // The next start clears out what nobody came back for.
    jobs.start(request("new"), () => Promise.resolve("ok"));
    expect((await jobs.read("old", 0, 0)).state).toBe("unknown");
    expect((await jobs.read("going", 0, 0)).state).toBe("running");
  });
});
