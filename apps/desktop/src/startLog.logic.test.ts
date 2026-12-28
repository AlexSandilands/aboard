import { describe, expect, it } from "vitest";
import { createStartLog, parseStartTimes } from "./startLog.logic.ts";

function startLog() {
  const lines: string[] = [];
  let now = 1000;
  const log = createStartLog(
    1000,
    (line) => lines.push(line),
    () => now,
  );
  return { log, lines, at: (time: number) => (now = time) };
}

describe("the start log", () => {
  it("writes one line, with how long after the start each stage was reached", () => {
    const { log, lines, at } = startLog();
    at(1200);
    log.reached("server");
    at(1250);
    log.reached("signed-in");
    log.stoppedAt("cortex-starting");
    expect(lines).toEqual([]);
    log.shown({ page: 1500.4, boards: 1600, tasks: 1700, cards: 1800 });
    log.shown({ page: 9000, boards: 9000, tasks: 9000, cards: 9000 });
    log.stoppedAt("unreachable");
    expect(lines).toEqual([
      "start: server answered 200 ms, signed in 250 ms, page loaded 500 ms, boards 600 ms, tasks 700 ms, first cards 800 ms",
    ]);
  });

  it("says where a start ended without the board, and leaves out what it never reached", () => {
    const { log, lines, at } = startLog();
    at(1300);
    log.reached("server");
    at(1400);
    log.stoppedAt("sign-in");
    expect(lines).toEqual(["start: server answered 300 ms, asked to sign in 400 ms"]);
  });
});

describe("the times a page sends", () => {
  it("keeps numbers only", () => {
    expect(parseStartTimes({ page: 5, boards: "7", tasks: Number.NaN, cards: null, extra: "x" })).toEqual({
      page: 5,
      boards: null,
      tasks: null,
      cards: null,
    });
    expect(parseStartTimes("5")).toBeNull();
    expect(parseStartTimes(null)).toBeNull();
  });
});
