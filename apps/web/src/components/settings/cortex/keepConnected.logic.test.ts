import type { DesktopBridge, DesktopKeepConnected } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { keepConnectedBridgeOf, keepConnectedView } from "./keepConnected.logic";

const state = (over: Partial<DesktopKeepConnected> = {}): DesktopKeepConnected => ({
  on: false,
  cortexHere: false,
  change: null,
  refusal: null,
  failed: null,
  lingerCommand: null,
  ...over,
});
const waiting = (work: number, agents: number, to = true) =>
  keepConnectedView(state({ on: !to, change: { to, stage: "waiting", work, agents, busy: null } })).progress;

describe("keepConnectedView", () => {
  it("shows a switch being made as it was asked for, and takes no other meanwhile", () => {
    expect(keepConnectedView(state())).toMatchObject({ checked: false, disabled: false, progress: null });
    const change = { stage: "downloading", work: 0, agents: 0, busy: null } as const;
    expect(keepConnectedView(state({ change: { to: true, ...change } }))).toMatchObject({
      checked: true,
      disabled: true,
    });
    expect(keepConnectedView(state({ on: true, change: { to: false, ...change } })).checked).toBe(false);
  });

  it("says what it waits for", () => {
    expect(waiting(2, 2)?.title).toBe("Changes when the 2 running tasks finish");
    expect(waiting(1, 1, false)?.title).toBe("Changes when the running task finishes");
    // An operation that is no agent's.
    expect(waiting(3, 2)?.title).toBe("Changes when what is running here finishes");
    expect(waiting(0, 0)?.title).toBe("Checking what is running here");
    const busy = "Boards are being brought in. Wait until that has finished.";
    const change = { to: true, stage: "waiting", work: 1, agents: 1, busy } as const;
    expect(keepConnectedView(state({ cortexHere: true, change })).progress).toMatchObject({
      title: "Changes when Cortex has finished",
      text: `${busy} Nothing new starts on this computer until then.`,
      canCancel: true,
    });
  });

  it("can be taken back until servers stop and start", () => {
    const canCancel = (stage: "downloading" | "waiting" | "switching") =>
      keepConnectedView(state({ change: { to: true, stage, work: 0, agents: 0, busy: null } })).progress?.canCancel;
    expect([canCancel("downloading"), canCancel("waiting"), canCancel("switching")]).toEqual([true, true, false]);
  });

  it("says that all of Cortex stays on where this computer runs it", () => {
    expect(keepConnectedView(state({ cortexHere: true })).description).toContain("every device");
    expect(keepConnectedView(state()).description).not.toContain("every device");
  });

  it("says that it ends with the user's session on a Mac", () => {
    expect(keepConnectedView(state(), true).description).toContain("while you are logged in to this Mac");
    expect(keepConnectedView(state()).description).not.toContain("logged in");
  });

  it("says why it can't be switched, and what went wrong", () => {
    expect(keepConnectedView(state({ refusal: "No." }))).toMatchObject({ disabled: true, refusal: "No." });
    const failed = { to: false, why: "It hung", stopped: false };
    expect(keepConnectedView(state({ on: true, failed })).failed).toEqual({
      title: "It couldn't be turned off, so nothing changed",
      text: "It hung",
    });
    // What ran before didn't start again.
    expect(keepConnectedView(state({ failed: { ...failed, stopped: true } })).failed).toEqual({
      title: "It couldn't be turned off, and this computer's server isn't running",
      text: "It hung. Quit the app and open it again.",
    });
  });
});

it("needs a shell with all three methods", () => {
  const methods = { getKeepConnected: async () => null, setKeepConnected() {}, cancelKeepConnected() {} };
  expect(keepConnectedBridgeOf(null)).toBeNull();
  expect(keepConnectedBridgeOf({ getKeepConnected: methods.getKeepConnected } as unknown as DesktopBridge)).toBeNull();
  expect(keepConnectedBridgeOf(methods as unknown as DesktopBridge)).not.toBeNull();
});
