import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTrials } from "./trials.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The health check has its own test (answering.test.ts). */
const noPort = { portWanted: () => false, answering: { start: async () => {}, stop: async () => {} } };

/** Trials of a shell script, for as long as the file `$TRIAL` is there. */
function trials({ limitMs = 20_000, betweenMs = 0, endingMs = 20_000, dataInUse = (): boolean => false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "trials-"));
  dirs.push(dir);
  const trial = join(dir, "trial");
  writeFileSync(trial, "");
  const signals = new EventEmitter();
  const starts: number[] = [];
  const didntStart = vi.fn<(why: string) => void>();
  const made = createTrials({
    countStart: () => starts.push(Date.now()) > 0,
    onTrial: () => existsSync(trial),
    didntStart,
    dataInUse,
    ...noPort,
    limitMs,
    betweenMs,
    endingMs,
    signals,
  });
  const run = (script: string) =>
    made.run({ file: "/bin/sh", args: ["-c", script], env: { ...process.env, TRIAL: trial, DIR: dir } });
  const pidIn = (name: string) => Number(readFileSync(join(dir, name), "utf8"));
  const there = (name: string) => vi.waitFor(() => expect(pidIn(name)).toBeGreaterThan(0));
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  return { run, signals, starts, didntStart, pidIn, there, alive };
}

describe.skipIf(process.platform === "win32")("a new version on trial", () => {
  it("is to be tried again when it ends without having shown that it works, whatever it ends with", async () => {
    const { run, starts } = trials();
    expect(await run("exit 1")).toBe("again");
    expect(await run("exit 0")).toBe("again");
    expect(starts).toHaveLength(2);
  });

  it("leaves with it, once it worked and has ended", async () => {
    expect(await trials().run('rm "$TRIAL"; exit 3')).toBe(3);
  });

  it("is ended with all it started when it takes too long, and that is kept", async () => {
    const { run, didntStart, pidIn, alive } = trials({ limitMs: 500 });
    expect(await run('sleep 60 & echo $! > "$DIR/pid"; wait')).toBe("again");
    expect(didntStart).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(alive(pidIn("pid"))).toBe(false));
  });

  it("isn't ended for the time once it works", async () => {
    const { run, didntStart } = trials({ limitMs: 200 });
    expect(await run('rm "$TRIAL"; sleep 0.6; exit 4')).toBe(4);
    expect(didntStart).not.toHaveBeenCalled();
  });

  it("ends the server that Litestream left behind", async () => {
    const { run, pidIn, alive } = trials();
    expect(await run('sleep 60 & echo $! > "$DIR/pid"; exit 1')).toBe("again");
    await vi.waitFor(() => expect(alive(pidIn("pid"))).toBe(false));
  });

  it("passes the host's stop on, and leaves instead of trying again", async () => {
    const { run, signals, there } = trials({ betweenMs: 60_000 });
    const ended = run('trap "exit 0" TERM; echo $$ > "$DIR/pid"; while :; do sleep 0.05; done');
    await there("pid");
    signals.emit("SIGTERM");
    expect(await ended).toBe(0);
  });

  it("leaves when it is stopped between two tries", async () => {
    const { run, signals, there, pidIn, alive } = trials({ betweenMs: 60_000 });
    const ended = run('echo $$ > "$DIR/pid"; exit 1');
    await there("pid");
    await vi.waitFor(() => expect(alive(pidIn("pid"))).toBe(false));
    // Its end is known here a moment after.
    await new Promise((resolve) => setTimeout(resolve, 50));
    signals.emit("SIGTERM");
    expect(await ended).toBe(0);
  });

  it("waits until the one it ended has let go of the data, and leaves the rest to the next start when it doesn't", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let looks = 0;
    expect(await trials({ dataInUse: () => ++looks < 3 }).run("exit 1")).toBe("again");
    expect(looks).toBe(3);
    expect(await trials({ endingMs: 50, dataInUse: () => true }).run("exit 1")).toBe(1);
  });

  it("isn't started when that can't be counted", async () => {
    const made = createTrials({
      countStart: () => false,
      onTrial: () => false,
      didntStart: () => {},
      dataInUse: () => false,
      ...noPort,
      signals: new EventEmitter(),
    });
    // It would answer with its exit code.
    expect(await made.run({ file: "/bin/sh", args: ["-c", "exit 7"], env: {} })).toBe("again");
  });

  it("is a failed try when it can't be started at all", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { starts } = trials();
    const made = createTrials({
      countStart: () => true,
      onTrial: () => true,
      didntStart: () => {},
      dataInUse: () => false,
      ...noPort,
      betweenMs: 0,
      signals: new EventEmitter(),
    });
    expect(await made.run({ file: "/no/such/program", args: [], env: {} })).toBe("again");
    expect(starts).toHaveLength(0);
  });
});
