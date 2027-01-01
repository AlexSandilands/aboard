import { describe, expect, it, vi } from "vitest";
import { defaultSignIn, moveActions, startChecked, startGate, signInOf } from "./serverMove.logic";

describe("signInOf", () => {
  it("refuses Tailscale sign-in for a Windows machine, which the new Cortex would refuse at start (R11)", () => {
    const form = {
      ...defaultSignIn(null),
      kind: "tailscale" as const,
      publicUrl: "https://e.ts.net",
      ownerEmail: "a@b.c",
    };
    expect(signInOf(form, { platform: "win32" })).toMatchObject({ problem: expect.stringContaining("Windows") });
    expect(signInOf(form, { platform: "linux" })).toHaveProperty("signIn");
  });
});

describe("a move under way", () => {
  it("cancels before the switch, finishes or rolls back after it", () => {
    expect(moveActions({ stage: "images" })).toMatchObject({ retry: false, cancel: true, finish: false });
    expect(moveActions({ stage: "copying" })).toMatchObject({ cancel: true, finish: false, rollback: false });
    expect(moveActions({ stage: "switching" })).toMatchObject({ cancel: false, finish: false, rollback: false });
    expect(moveActions({ stage: "verifying" })).toMatchObject({ cancel: false, finish: true, rollback: true });
    expect(moveActions({ stage: "waiting" })).toMatchObject({ retry: true, cancel: true });
    expect(moveActions({ stage: "rolling-back" })).toMatchObject({ retry: true, cancel: true, rollback: false });
  });
});

describe("startChecked", () => {
  const idle = { data: { move: null, movedTo: null }, error: null };

  it("posts nothing once the dialog is cancelled, escaped, edited or gone while the read is held", async () => {
    const start = vi.fn<() => void>();
    const gate = startGate();
    let answer: (value: typeof idle) => void = () => {};
    const held = new Promise<typeof idle>((resolve) => (answer = resolve));
    const result = startChecked(() => held, start, gate.next());
    // Cancel, Escape, an edit and the dialog unmounting all drop the attempt.
    gate.drop();
    answer(idle);
    await expect(result).resolves.toBe("dropped");
    expect(start).not.toHaveBeenCalled();
  });
});
