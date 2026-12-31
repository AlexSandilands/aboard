import { describe, expect, it } from "vitest";
import { inCommands, waitUntil } from "./text.ts";

describe("inCommands", () => {
  it("names the command of a tool, with the task a call of it names", () => {
    expect(inCommands('Send it a message with message_task_thread("#7", ...) instead.')).toBe(
      "Send it a message with `tasks message 7` instead.",
    );
    expect(inCommands("Use set_plan, or ask its thread to (message_task_thread).")).toBe(
      "Use `plan set`, or ask its thread to (`tasks message`).",
    );
  });
});

describe("waitUntil", () => {
  it.each([
    [120 * 60, "in 2 hours"],
    [85 * 60, "in 1 hour 25 minutes"],
    [84 * 60 + 1, "in 1 hour 25 minutes"],
    [61 * 60, "in 1 hour 1 minute"],
    [59 * 60 + 1, "in 1 hour"],
    [30 * 60, "in 30 minutes"],
    [61, "in 2 minutes"],
    [20, "in 1 minute"],
    [0, "in 1 minute"],
  ])("never says less than the %i seconds left", (seconds, text) => {
    const now = Date.parse("2026-12-31T10:00:00Z");
    expect(waitUntil(new Date(now + seconds * 1000).toISOString(), now)).toBe(text);
  });
});
