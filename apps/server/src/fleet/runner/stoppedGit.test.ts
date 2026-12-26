import type { ChildProcess } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { ACTIVITY_READ_OPERATION, FS_BROWSE_OPERATION, PROJECT_ICONS_OPERATION } from "@repo/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defaultRunGit, stoppableGit, type RunGit } from "../../integrations/backup/backup.ts";
import { findIconCandidatesCached } from "../../projectIcons.ts";
import { createGitFixture } from "../../test/gitRepo.ts";
import { PROCESS_TEST_TIMEOUT, PROCESS_WAIT } from "../../test/timeouts.ts";
import { activityReadOperation } from "./activityOperation.ts";
import { folderOperations } from "./folderOperations.ts";
import { createMachineJobs } from "./jobs.ts";
import { operationExec, type MachineOperation } from "./operations.ts";

// What a stopped operation leaves of an ordinary git command (not a pipe) that takes long: nothing, as it would hold the
// project's folder, which Windows won't remove meanwhile.

let fixture: ReturnType<typeof createGitFixture>;
let children: ChildProcess[] = [];
const onChild = (message: unknown) => {
  const { process: child } = message as { process: ChildProcess };
  // Node announces a child before it starts, so what it runs is known a moment later. Not Windows' taskkill.
  queueMicrotask(() => {
    if (child.spawnfile === "git") children.push(child);
  });
};
beforeEach(() => {
  fixture = createGitFixture();
  children = [];
  subscribe("child_process", onChild);
});
afterEach(() => {
  unsubscribe("child_process", onChild);
  for (const child of children) child.kill();
  return fixture.cleanup();
});

/** Real git that never ends by itself: it waits for a stdin nobody closes. */
const slowGit: RunGit = (_args, cwd, env, signal) => defaultRunGit(["cat-file", "--batch"], cwd, env, signal);
const hasEnded = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;
const started = (count = 1) =>
  vi.waitFor(() => expect(children.filter((c) => c.pid !== undefined)).toHaveLength(count), PROCESS_WAIT);

const [browse, icons] = folderOperations({ runGit: slowGit });
const operations: Array<[string, MachineOperation, unknown]> = [
  [
    "activity.read",
    activityReadOperation({ runGit: slowGit, usage: { report: () => Promise.resolve([]) } }),
    ACTIVITY_READ_OPERATION.args.parse({ since: null }),
  ],
  ["the folder picker", browse!, FS_BROWSE_OPERATION.args.parse({ path: "" })],
  ["the icon picker", icons!, PROJECT_ICONS_OPERATION.args.parse({})],
];

const run = (operation: MachineOperation, args: unknown, signal: AbortSignal) =>
  operation.run({
    args,
    cwd: fixture.checkout,
    signal,
    update: () => {},
    exec: operationExec(fixture.checkout, signal, Date.now() + 60_000),
  });

it.each(operations)(
  "%s ends its git before it answers, once it is stopped",
  async (_name, operation, args) => {
    const controller = new AbortController();
    const outcome = run(operation, args, controller.signal).then(
      () => children.map(hasEnded),
      () => children.map(hasEnded),
    );
    await started();
    controller.abort(new Error("stopped"));
    // One git, and no other after it.
    expect(await outcome).toEqual([true]);
    expect(children).toHaveLength(1);
  },
  PROCESS_TEST_TIMEOUT,
);

it(
  "a closing runner ends the git its operations are waiting for",
  async () => {
    const jobs = createMachineJobs();
    for (const [name, operation, args] of operations) {
      jobs.start({ id: name, kind: "operation" }, (_request, _update, signal) => run(operation, args, signal), {
        cancellable: true,
      });
    }
    await started(operations.length);
    await jobs.close();
    // A busy Windows may take longer to end them than closing waits; left alone they would never end.
    await vi.waitFor(() => expect(children.every(hasEnded)).toBe(true), PROCESS_WAIT);
    expect(children).toHaveLength(operations.length);
  },
  PROCESS_TEST_TIMEOUT,
);

it(
  "work that ran several git at once answers only when they have all ended",
  async () => {
    const controller = new AbortController();
    const runGit = stoppableGit(slowGit, controller.signal);
    const both = Promise.all([runGit([], fixture.checkout), runGit([], fixture.checkout)]).catch(
      (error: Error) => `${error.message}: ${children.map(hasEnded).join()}`,
    );
    await started(2);
    controller.abort(new Error("stopped"));
    expect(await both).toBe("stopped: true,true");
    await expect(runGit([], fixture.checkout)).rejects.toThrow("stopped");
    expect(children).toHaveLength(2);
  },
  PROCESS_TEST_TIMEOUT,
);

it(
  "an icon scan that was stopped is neither remembered nor another picker's answer",
  async () => {
    const controller = new AbortController();
    const stopped = findIconCandidatesCached(fixture.checkout, slowGit, controller.signal);
    const waiting = findIconCandidatesCached(fixture.checkout, defaultRunGit);
    const outcome = stopped.catch((error: Error) => error.message);
    await started();
    controller.abort(new Error("stopped"));
    expect(await outcome).toBe("stopped");
    expect(await waiting).toEqual([]);
    expect(await findIconCandidatesCached(fixture.checkout, defaultRunGit)).toEqual([]);
  },
  PROCESS_TEST_TIMEOUT,
);
