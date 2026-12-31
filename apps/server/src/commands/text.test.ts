import { describe, expect, it } from "vitest";
import { inCommands } from "./text.ts";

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
