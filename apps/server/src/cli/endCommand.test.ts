import { describe, expect, it } from "vitest";
import { endCommand, type CommandProcess } from "./endCommand.ts";

/** A stream whose writes call back only when `flush` is called, as an async pipe would. */
function slowStream() {
  const pending: (() => void)[] = [];
  return {
    write(_chunk: string, callback: () => void): boolean {
      pending.push(callback);
      return false;
    },
    flush(): void {
      for (const callback of pending.splice(0)) callback();
    },
  };
}

function fakeProcess(parentPort: unknown) {
  const stdout = slowStream();
  const stderr = slowStream();
  const exits: number[] = [];
  const proc: CommandProcess = { parentPort, stdout, stderr, exitCode: undefined, exit: (code) => exits.push(code) };
  return { proc, stdout, stderr, exits };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("endCommand", () => {
  it("in a utilityProcess, exits with the code once stdout and stderr have flushed", async () => {
    const { proc, stdout, stderr, exits } = fakeProcess({});
    const ended = endCommand(3, proc);
    await settle();
    expect(proc.exitCode).toBe(3);
    expect(exits).toEqual([]);

    stdout.flush();
    await settle();
    expect(exits).toEqual([]);

    stderr.flush();
    await ended;
    expect(exits).toEqual([3]);
  });

  it("from a terminal, only sets the exit code and leaves exiting to Node", async () => {
    const { proc, exits } = fakeProcess(undefined);
    await endCommand(0, proc);
    expect(proc.exitCode).toBe(0);
    expect(exits).toEqual([]);
  });
});
