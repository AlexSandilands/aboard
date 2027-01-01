import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { defineMachineOperation, heldForUpdateReason } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { PROCESS_TEST_TIMEOUT } from "../../test/timeouts.ts";
import { RunAbandonedError } from "../../sail/types.ts";
import type { FolderGate } from "./folderReads.ts";
import { defineOperation, type MachineOperation } from "./operations.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const ECHO = defineMachineOperation({
  id: "test.echo",
  scopes: ["machine"],
  args: z.object({ text: z.string() }),
  timeoutMs: 30_000,
});
const WHERE = defineMachineOperation({
  id: "test.where",
  scopes: ["project"],
  args: z.object({}),
  timeoutMs: 30_000,
});
const HANG = defineMachineOperation({
  id: "test.hang",
  scopes: ["machine"],
  args: z.object({ pidFile: z.string() }),
  timeoutMs: 60_000,
});
/** Refused as it would start its program, as a task's start lease refuses (ADR 0048). */
const REFUSED = defineMachineOperation({
  id: "test.refused",
  scopes: ["machine"],
  args: z.object({}),
  timeoutMs: 30_000,
});
/** A short look, which a machine takes while Cortex waits to update itself. */
const LOOK = defineMachineOperation({
  id: "test.look",
  whileUpdating: true,
  scopes: ["machine"],
  args: z.object({}),
  timeoutMs: 30_000,
});
/** Known to the board, not to the machine's version. */
const NEWER = defineMachineOperation({ id: "test.newer", scopes: ["machine"], args: z.object({}), timeoutMs: 1_000 });

const OPERATIONS: MachineOperation[] = [
  defineOperation({
    spec: ECHO,
    run: async ({ args, cwd, exec }) => {
      const got = await exec(process.execPath, [
        "-e",
        // The folder's name alone: the whole path of a Mac's temp folder can look like a key, and is then redacted.
        "console.log(process.argv[1]); console.error(path.basename(process.cwd()))",
        args.text,
      ]);
      return { cwd, ...got };
    },
  }),
  defineOperation({ spec: LOOK, run: () => Promise.resolve({ seen: true }) }),
  defineOperation({ spec: WHERE, run: ({ cwd }) => Promise.resolve({ cwd }) }),
  defineOperation({
    spec: REFUSED,
    run: () => Promise.reject(new RunAbandonedError("its leave from the board to start ran out")),
  }),
  defineOperation({
    spec: HANG,
    run: async ({ args, exec, update }) => {
      update({ started: true });
      // A child of its own too: the whole tree must go.
      await exec(process.execPath, [
        "-e",
        `const { spawn } = require("node:child_process");
         const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
         require("node:fs").writeFileSync(process.argv[1], String(child.pid));
         setInterval(() => {}, 1000);`,
        args.pidFile,
      ]);
      return { finished: true };
    },
  }),
];

async function setup(folderGate?: FolderGate) {
  const home = mkdtempSync(join(tmpdir(), "taskless-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const pair = await createBoardAndRunner({
    runner: {
      runnerHost: {
        operations: OPERATIONS,
        home: () => home,
        ...(folderGate ? { folderGate } : {}),
        // A clone that leaves an empty folder: enough for the machine to take the project as its own.
        clone: (_url, dir) => {
          mkdirSync(dir, { recursive: true });
          return Promise.resolve({ code: 0, stdout: "", stderr: "" });
        },
      },
    },
  });
  cleanups.push(pair.stop);
  const work = pair.board.integrations.remoteWork;
  return { ...pair, home, work };
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("a job on a machine without a task", () => {
  it(
    "runs a machine-wide operation in the machine user's home, with secrets taken out of its output",
    async () => {
      const { work, machine, home, net } = await setup();
      const token = `ghp_${"a".repeat(36)}`;
      const out = (await work.taskless(machine.id, { scope: "machine" }, ECHO, { text: `hello ${token}` })) as {
        cwd: string;
        exitCode: number;
        stdout: string;
        output: string;
      };
      expect(out.cwd).toBe(home);
      expect(out.exitCode).toBe(0);
      expect(out.stdout).toMatch(/^hello /);
      expect(out.stdout).not.toContain(token);
      expect(out.output).toContain(basename(home));
      // The board read it to its end and told the machine it may forget it.
      expect(net.sent.some((r) => r.method === "DELETE" && r.path.startsWith("/fleet/jobs/operation-"))).toBe(true);
    },
    PROCESS_TEST_TIMEOUT,
  );

  it(
    "stops one that runs past its timeout, killing everything it started",
    async () => {
      const { work, machine, home } = await setup();
      const pidFile = join(home, "pid");
      await expect(
        work.taskless(machine.id, { scope: "machine" }, HANG, { pidFile }, { timeoutMs: 1_500 }),
      ).rejects.toThrow("It was stopped after 1.5 s");
      const pid = Number(readFileSync(pidFile, "utf8"));
      await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 10_000 });
    },
    PROCESS_TEST_TIMEOUT,
  );

  it(
    "cancels one the board no longer wants, killing everything it started",
    async () => {
      const { work, machine, home } = await setup();
      const pidFile = join(home, "pid");
      const cancel = new AbortController();
      const running = work.taskless(machine.id, { scope: "machine" }, HANG, { pidFile }, { signal: cancel.signal });
      running.catch(() => {});
      await vi.waitFor(() => expect(existsSync(pidFile) && readFileSync(pidFile, "utf8")).toBeTruthy(), {
        timeout: 20_000,
      });
      const pid = Number(readFileSync(pidFile, "utf8"));
      cancel.abort();
      await expect(running).rejects.toMatchObject({ code: "CONFLICT", message: "It was cancelled on engine" });
      await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 10_000 });
    },
    PROCESS_TEST_TIMEOUT,
  );

  it(
    "cancels one whose cancel goes out before the machine has it, so the first DELETE stops nothing",
    async () => {
      const { work, machine, home, runner, net } = await setup();
      const pidFile = join(home, "pid");
      const cancel = new AbortController();
      const running = work.taskless(machine.id, { scope: "machine" }, HANG, { pidFile }, { signal: cancel.signal });
      running.catch(() => {});
      // Before the POST has reached the machine.
      cancel.abort();
      await expect(running).rejects.toMatchObject({ code: "CONFLICT", message: "It was cancelled on engine" });
      expect(net.sent.filter((r) => r.method === "DELETE").length).toBeGreaterThan(0);
      await vi.waitFor(() => expect(runner.integrations.runnerHost.jobs.inFlight()).toBe(0), { timeout: 15_000 });
      // The cancel may have stopped it before it started anything, or as it made the file, which is then empty (and pid 0
      // always counts as alive). What it did start is gone.
      const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) || null : null;
      await vi.waitFor(() => expect(pid === null || !alive(pid)).toBe(true), { timeout: 10_000 });
    },
    PROCESS_TEST_TIMEOUT,
  );

  it("counts what runs an agent as an agent at work, and a clone or a check only as work an update waits for", async () => {
    const { runner, board, machine } = await setup();
    const { jobs } = runner.integrations.runnerHost;
    const ends: Array<() => void> = [];
    const going = (id: string, agent: boolean) =>
      jobs.start({ id, kind: "operation" }, () => new Promise<void>((resolve) => ends.push(resolve)), { agent });
    const shown = async () => {
      await board.integrations.fleet.check(machine.id);
      const [m] = board.integrations.fleet.list().machines;
      return { runs: m?.runsInFlight, agents: m?.agentsAtWork };
    };
    going("clone", false);
    expect(await shown()).toEqual({ runs: 1, agents: 0 });
    going("review", true);
    expect(await shown()).toEqual({ runs: 2, agents: 1 });
    for (const end of ends) end();
    await vi.waitFor(() => expect(jobs.inFlight()).toBe(0));
    expect(await shown()).toEqual({ runs: 0, agents: 0 });
  });

  it("starts nothing but a short look on a machine that waits for Cortex to update itself", async () => {
    const { board, machine, work, net } = await setup();
    const held = vi.spyOn(board.services.fleet, "heldForUpdate").mockImplementation((id) => id === machine.id);
    net.sent.length = 0;
    await expect(work.taskless(machine.id, { scope: "machine" }, ECHO, { text: "hi" })).rejects.toMatchObject({
      code: "CONFLICT",
      message: heldForUpdateReason("engine"),
    });
    expect(net.sent).toEqual([]);
    expect(await work.taskless(machine.id, { scope: "machine" }, LOOK, {})).toEqual({ seen: true });
    // Another machine's update, or this one's cancelled.
    held.mockImplementation((id) => id === "another");
    expect(await work.taskless(machine.id, { scope: "machine" }, ECHO, { text: "hi" })).toMatchObject({ exitCode: 0 });
  });

  it("counts one from before the machine knows of it until it has ended, however it ends", async () => {
    const { machine, work, net } = await setup();
    let arrive = () => {};
    const arriving = new Promise<void>((resolve) => (arrive = resolve));
    net.arriving = () => arriving;
    const going = work.taskless(machine.id, { scope: "machine" }, LOOK, {});
    expect([work.tasklessNow(machine.id), work.tasklessNow("another")]).toEqual([1, 0]);
    net.arriving = null;
    arrive();
    await going;
    expect(work.tasklessNow(machine.id)).toBe(0);
    await expect(work.taskless(machine.id, { scope: "machine" }, NEWER, {})).rejects.toThrow("doesn't know");
    expect(work.tasklessNow(machine.id)).toBe(0);
  });

  it("refuses an operation the machine's version doesn't know, and arguments the operation can't take", async () => {
    const { work, machine, net } = await setup();
    await expect(work.taskless(machine.id, { scope: "machine" }, NEWER, {})).rejects.toMatchObject({
      code: "VALIDATION",
      message: `engine's version doesn't know the operation "test.newer"; update it`,
    });
    net.sent.length = 0;
    await expect(
      work.taskless(machine.id, { scope: "machine" }, ECHO, { text: 3 } as unknown as { text: string }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(work.taskless(machine.id, { scope: "project", projectId: "p" }, ECHO, { text: "x" })).rejects.toThrow(
      /doesn't run in a project/,
    );
    // Neither was sent.
    expect(net.sent.filter((r) => r.path === "/fleet/jobs")).toEqual([]);
  });
});
