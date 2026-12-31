import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CLOCK_SLACK_MS, createCodexTurnReader, DEEP_SEARCH_MS, TAIL_BYTES } from "./codexState.ts";

const THREAD = "019b2c3d-4e5f-7a6b-8c9d-0e1f2a3b4c5d";

let home: string;
let log: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "codex-state-"));
  const folder = join(home, "sessions", "2026", "03", "04");
  mkdirSync(folder, { recursive: true });
  log = join(folder, `rollout-2026-03-04T10-00-00-${THREAD}.jsonl`);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

// The shapes codex-cli 0.180.0 writes, with the fields that don't matter here left out.
const line = (type: string, payload: object) =>
  `${JSON.stringify({ timestamp: "2026-03-04T10:00:00.000Z", type, payload })}\n`;
const event = (type: string, turnId?: string) => line("event_msg", { type, ...(turnId ? { turn_id: turnId } : {}) });
const output = (bytes: number) =>
  line("response_item", { type: "function_call_output", output: "x".repeat(Math.max(0, bytes)) });

describe("the turn of a Codex thread", () => {
  it.each([
    ["a turn begun", [event("task_started", "1")], "busy"],
    ["a turn finished", [event("task_started", "1"), event("task_complete", "1")], "idle"],
    ["a turn stopped by the user", [event("task_started", "1"), event("turn_aborted", "1")], "idle"],
    ["the other names of the events", [event("turn_started", "1"), event("turn_complete", "1")], "idle"],
    ["a second turn", [event("task_started", "1"), event("task_complete", "1"), event("task_started", "2")], "busy"],
    ["the end of another turn", [event("task_started", "2"), event("task_complete", "1")], "busy"],
    ["what follows the end", [event("task_complete", "1"), event("token_count"), output(10)], "idle"],
    ["no turn yet", [line("session_meta", { id: THREAD })], null],
    ["events quoted in a message", [line("response_item", { text: '"event_msg" "task_complete"' })], null],
    ["a line that isn't JSON", [event("task_started", "1"), '{"type":"event_msg", oops\n'], "busy"],
    ["a damaged start of a turn", [event("task_complete", "1"), '{"type":"event_msg", oops\n', output(10)], null],
    ["a start cut off before its type", [event("task_complete", "1"), '{"timestamp":"2026' + output(10)], null],
    ["an event with no name", [event("task_complete", "1"), line("event_msg", {}), output(10)], null],
    [
      "a turn that ended after a damaged line",
      [event("task_complete", "1"), "{oops\n", event("task_complete", "2")],
      "idle",
    ],
  ])("goes by %s", async (_what, lines, expected) => {
    writeFileSync(log, lines.join(""));
    expect(await createCodexTurnReader(home).read(THREAD)).toBe(expected);
  });

  it("doesn't take a turn that was cut off with an earlier process for one that runs", async () => {
    writeFileSync(log, event("task_started", "1"));
    const reader = createCodexTurnReader(home);
    const begun = Date.parse("2026-03-04T10:00:00.000Z");
    expect(await reader.read(THREAD, begun - 5000)).toBe("busy");
    // The process's start is worked out from the clock, which may have been set since: too close to tell.
    expect(await reader.read(THREAD, begun + CLOCK_SLACK_MS)).toBe("busy");
    expect(await reader.read(THREAD, begun + CLOCK_SLACK_MS + 1)).toBeNull();
    writeFileSync(log, event("task_started", "1") + event("task_complete", "1"));
    expect(await reader.read(THREAD, begun + 2 * CLOCK_SLACK_MS)).toBe("idle");
  });

  it("doesn't call a thread idle while a line is half written: it may begin a turn", async () => {
    const next = event("task_started", "2");
    writeFileSync(log, event("task_complete", "1") + next.slice(0, 40));
    const reader = createCodexTurnReader(home);
    expect(await reader.read(THREAD)).toBeNull();
    appendFileSync(log, next.slice(40));
    expect(await reader.read(THREAD)).toBe("busy");
  });

  it("follows a log as it grows, and says nothing once more was written than it reads", async () => {
    writeFileSync(log, event("task_started", "1"));
    const reader = createCodexTurnReader(home);
    expect(await reader.read(THREAD)).toBe("busy");
    appendFileSync(log, output(TAIL_BYTES - 1000));
    expect(await reader.read(THREAD)).toBe("busy");
    appendFileSync(log, event("task_complete", "1"));
    expect(await reader.read(THREAD)).toBe("idle");
    // A turn may have begun in the part that was passed over.
    appendFileSync(log, output(1000) + output(TAIL_BYTES + 1000));
    expect(await reader.read(THREAD)).toBeNull();
    appendFileSync(log, event("task_complete", "2"));
    expect(await reader.read(THREAD)).toBe("idle");
  });

  it("reads only the end of a long log it hasn't seen", async () => {
    writeFileSync(log, event("task_started", "1") + output(TAIL_BYTES + 1000));
    expect(await createCodexTurnReader(home).read(THREAD)).toBeNull();
    appendFileSync(log, event("task_complete", "1"));
    expect(await createCodexTurnReader(home).read(THREAD)).toBe("idle");
  });

  it("finds a log that was archived, and one that appears later once it looks again", async () => {
    let now = Date.parse("2026-03-10T10:00:00Z");
    const reader = createCodexTurnReader(home, () => now);
    expect(await reader.read(THREAD)).toBeNull();
    writeFileSync(log, event("task_complete", "1"));
    expect(await reader.read(THREAD)).toBeNull();
    now += DEEP_SEARCH_MS;
    expect(await reader.read(THREAD)).toBe("idle");
    mkdirSync(join(home, "archived_sessions"));
    renameSync(log, join(home, "archived_sessions", `rollout-2026-03-04T10-00-00-${THREAD}.jsonl`));
    now += DEEP_SEARCH_MS;
    expect(await reader.read(THREAD)).toBe("idle");
  });
});
