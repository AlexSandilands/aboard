import { spawn, type ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pauseProcesses } from "./pauseProcesses.ts";

const started: ChildProcess[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  // Not SIGTERM: one a failed test left stopped would ignore it.
  for (const child of started.splice(0)) child.kill("SIGKILL");
});

/** A process that says something every 20 ms, and how much it has said. */
async function talker() {
  const child = spawn(process.execPath, ["-e", "setInterval(() => console.log('here'), 20)"]);
  started.push(child);
  let said = 0;
  child.stdout.on("data", () => (said += 1));
  await vi.waitFor(() => expect(said).toBeGreaterThan(0), 10_000);
  const talks = async () => {
    // What it said before it was stopped may still be on its way.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const before = said;
    await new Promise((resolve) => setTimeout(resolve, 200));
    return said > before;
  };
  return { pid: child.pid!, talks };
}

/** Another process that stops `pids` and then waits, as the measurement does. */
async function pauser(pids: number[], then = "setInterval(() => {}, 1000)") {
  const from = new URL("./pauseProcesses.ts", import.meta.url).href;
  const script = `import { pauseProcesses } from ${JSON.stringify(from)};
    pauseProcesses(${JSON.stringify(pids)});
    console.log("paused");
    ${then};`;
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", script]);
  started.push(child);
  const ended = new Promise<NodeJS.Signals | number | null>((resolve) =>
    child.once("exit", (code, signal) => resolve(signal ?? code)),
  );
  await new Promise((resolve) => child.stdout.once("data", resolve));
  return { child, ended };
}

// Windows has no signal that stops a process.
describe.skipIf(process.platform === "win32")("stopped processes", () => {
  it("go on when they are let, and one that has ended holds up none of them", async () => {
    const [one, two] = [await talker(), await talker()];
    const goOn = pauseProcesses([one.pid, two.pid]);
    expect(await Promise.all([one.talks(), two.talks()])).toEqual([false, false]);
    process.kill(one.pid, "SIGKILL");
    await vi.waitFor(() => expect(() => process.kill(one.pid, 0)).toThrow("ESRCH"), 10_000);
    goOn();
    expect(await two.talks()).toBe(true);
  });

  it.each(["SIGINT", "SIGTERM"] as const)(
    "go on when what stopped them gets %s, which still ends it",
    async (signal) => {
      const { pid, talks } = await talker();
      const { child, ended } = await pauser([pid]);
      expect(await talks()).toBe(false);
      child.kill(signal);
      expect(await ended).toBe(signal);
      expect(await talks()).toBe(true);
    },
  );

  it("go on when what stopped them fails", async () => {
    const { pid, talks } = await talker();
    const { ended } = await pauser([pid], `setTimeout(() => { throw new Error("no") }, 300)`);
    expect(await ended).toBe(1);
    expect(await talks()).toBe(true);
  });

  it("go on when one of them can't be stopped", () => {
    const sent: Array<[number, unknown]> = [];
    vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      sent.push([pid, signal]);
      if (pid === 2) throw Object.assign(new Error("not yours"), { code: "EPERM" });
      return true;
    });
    const listening = process.listenerCount("SIGINT");
    expect(() => pauseProcesses([1, 2, 3])).toThrow("not yours");
    expect(sent).toEqual([
      [1, "SIGSTOP"],
      [2, "SIGSTOP"],
      [1, "SIGCONT"],
    ]);
    expect(process.listenerCount("SIGINT")).toBe(listening);
  });
});
