import { describe, expect, it } from "vitest";
import { launchCommandId } from "./taskLaunch.ts";

describe("launchCommandId", () => {
  it("is the same for every attempt at the task's next thread, and new once one is linked", () => {
    expect(launchCommandId("t", 0)).toBe(launchCommandId("t", 0));
    expect(launchCommandId("t", 1)).not.toBe(launchCommandId("t", 0));
    expect(launchCommandId("t", 0)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
