import { describe, expect, it } from "vitest";
import type { ShellPage } from "./shellPage.logic.ts";
import { RELOAD_WINDOW_MS, decideGone, reloadTarget, type Gone } from "./windowRecovery.logic.ts";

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

describe("reloadTarget", () => {
  const cortex = "https://cortex.example.com";
  const board = `${cortex}/b/k3f9x2ab/?task=12&view=mine#plan`;

  it("opens the app's own page again as it was, whatever the address says", () => {
    const pages: ShellPage[] = [
      { kind: "first-run", oldBoard: null, platform: "linux", back: false },
      { kind: "sign-in", cortexUrl: cortex, status: "waiting", error: null, canChoose: true },
      { kind: "cortex-stopped", error: "Port in use", canRestart: true, canChoose: true },
    ];
    for (const page of pages) {
      for (const url of ["data:text/html,page", board, ""]) {
        expect(reloadTarget(page, url, cortex)).toEqual({ kind: "shell-page", page });
      }
    }
  });

  it("opens a board at its whole address", () => {
    for (const url of [board, `${cortex}/b/my-work/?task=12`]) {
      expect(reloadTarget(null, url, cortex)).toEqual({ kind: "url", url });
    }
  });

  it("opens the board last shown when the address is none of Cortex's", () => {
    for (const url of ["", "about:blank", "data:text/html,page", "https://elsewhere.example.com/b/k3f9x2ab/?task=12"]) {
      expect(reloadTarget(null, url, cortex)).toEqual({ kind: "shown" });
    }
    expect(reloadTarget(null, board, null)).toEqual({ kind: "shown" });
  });
});
