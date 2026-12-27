import { describe, expect, it } from "vitest";
import { RELOAD_WINDOW_MS, decideGone, type Gone } from "./windowRecovery.logic.ts";

const now = 1_000_000;
const crash = (over: Partial<Gone> = {}) =>
  decideGone({ reason: "crashed", quitting: false, shown: true, reloads: [], now, ...over });

describe("decideGone", () => {
  it("reloads after a crash, whatever ended the process, also while hidden", () => {
    for (const reason of ["crashed", "killed", "oom", "abnormal-exit", "launch-failed"]) {
      expect(crash({ reason })).toBe("reload");
    }
    expect(crash({ shown: false })).toBe("reload");
  });

  it("ignores a clean exit and anything while quitting", () => {
    expect(crash({ reason: "clean-exit" })).toBe("ignore");
    expect(crash({ quitting: true })).toBe("ignore");
    expect(crash({ quitting: true, reloads: [now - 2, now - 1] })).toBe("ignore");
  });

  it("asks at the third crash within a minute", () => {
    expect(crash({ reloads: [now - 1000] })).toBe("reload");
    expect(crash({ reloads: [now - RELOAD_WINDOW_MS + 1, now - 1000] })).toBe("ask");
    expect(crash({ reloads: [now - RELOAD_WINDOW_MS, now - 1000] })).toBe("reload");
  });

  it("waits with the question while the window is hidden", () => {
    expect(crash({ shown: false, reloads: [now - 2000, now - 1000] })).toBe("ask-once-shown");
  });
});
