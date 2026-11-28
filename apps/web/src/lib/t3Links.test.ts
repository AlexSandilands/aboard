import type { T3IntegrationStatus, T3ThreadRef } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { t3LinkTargets } from "./t3Links";

const t3 = { origin: "http://127.0.0.1:3773" } as T3IntegrationStatus;
const board: T3ThreadRef = { environmentId: "env-1", threadId: "thread-1" };
const onMachine: T3ThreadRef = { ...board, machine: { id: "m1", name: "Engine" } };

describe("t3LinkTargets", () => {
  it("offers the desktop app and the board's T3 in a browser for a board thread", () => {
    const targets = t3LinkTargets(board, t3, undefined);
    expect(targets.primary).toEqual({ href: "t3code://threads/env-1/thread-1", label: "Open in T3 Code desktop" });
    expect(targets.secondary).toEqual({ href: "http://127.0.0.1:3773/env-1/thread-1", label: "Open in browser" });
  });

  it("makes the browser link primary when the setting asks for it", () => {
    const targets = t3LinkTargets(board, t3, { t3LinkTarget: "browser" });
    expect(targets.primary.label).toBe("Open in browser");
    expect(targets.secondary?.label).toBe("Open in T3 Code desktop");
  });

  it("offers no browser link for a machine's thread: the board's T3 origin isn't that machine's", () => {
    const targets = t3LinkTargets(onMachine, t3, undefined);
    expect(targets.primary.label).toBe("Open in T3 Code desktop");
    expect(targets.secondary).toBeNull();
  });

  it("keeps the desktop link first for a machine's thread even when the setting prefers the browser", () => {
    const targets = t3LinkTargets(onMachine, t3, { t3LinkTarget: "browser" });
    expect(targets.primary.label).toBe("Open in T3 Code desktop");
    expect(targets.secondary).toBeNull();
  });
});
