import type { Machine, MachineProjectT3 } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { askMachineT3, heldT3Entry, t3InMenus } from "./machineT3.logic";

const hold = { machineId: "m1", machineName: "engine" };
const machine = (over: Partial<Pick<Machine, "connection" | "t3">> = {}) => ({
  name: "engine",
  connection: "connected" as Machine["connection"],
  t3: { state: "connected", detail: null } as Machine["t3"],
  ...over,
});
const project = (state: MachineProjectT3["state"], detail: string | null = null): MachineProjectT3 => ({
  state,
  t3Project: null,
  via: null,
  canAdd: state !== "in-t3",
  detail,
});

describe("heldT3Entry", () => {
  it("is on once the machine's T3 Code has the project", () => {
    expect(heldT3Entry(hold, machine(), project("in-t3"), "App")).toEqual({ enabled: true, reason: null });
  });

  it("is off, with where to add it, while the project isn't in T3 Code there", () => {
    expect(heldT3Entry(hold, machine(), project("not-in-t3"), "App")).toEqual({
      enabled: false,
      reason: "App isn't a project in T3 Code on engine yet; add it under Settings › Fleet › engine › Projects",
    });
    expect(heldT3Entry(hold, machine(), project("gone"), "App").reason).toMatch(/was removed; add it again/);
  });

  it("is off while the machine or its T3 Code can't be reached, whatever the project", () => {
    expect(heldT3Entry(hold, undefined, undefined, "App")).toEqual({
      enabled: false,
      reason: "engine isn't connected",
    });
    expect(heldT3Entry(hold, machine({ connection: "unreachable" }), undefined, "App").enabled).toBe(false);
    expect(heldT3Entry(hold, machine({ t3: { state: "not-running", detail: null } }), undefined, "App").reason).toBe(
      "T3 Code isn't running on engine",
    );
    expect(heldT3Entry(hold, machine({ t3: { state: "read-only", detail: null } }), undefined, "App").reason).toMatch(
      /read-only/,
    );
  });

  it("stays on while the project's state isn't known, so the launch window says what the machine answers", () => {
    expect(heldT3Entry(hold, machine(), undefined, "App").enabled).toBe(true);
    expect(heldT3Entry(hold, machine(), project("unavailable", "update it"), "App").enabled).toBe(true);
    // A runner too old to report its T3 Code.
    expect(heldT3Entry(hold, machine({ t3: null }), undefined, "App").enabled).toBe(true);
  });
});

describe("askMachineT3 and t3InMenus", () => {
  it("asks only a connected machine whose T3 Code is connected", () => {
    expect(askMachineT3(machine())).toBe(true);
    expect(askMachineT3(machine({ t3: { state: "read-only", detail: null } }))).toBe(false);
    expect(askMachineT3(undefined)).toBe(false);
  });

  it("shows a cloud board's machine's T3 Code without it being added there, unless it is hidden", () => {
    expect(t3InMenus({ providers: [] }, true)).toBe(true);
    const hidden = { "t3-code": false, "claude-code": true, codex: true, "copilot-cli": true, antigravity: true };
    expect(t3InMenus({ providers: [], handoffMenus: hidden }, true)).toBe(false);
  });

  it("shows T3 Code in the menus when it is added, on and not hidden", () => {
    const providers = [{ id: "t3-code" as const, enabled: true }];
    expect(t3InMenus({ providers })).toBe(true);
    expect(
      t3InMenus({
        providers,
        handoffMenus: { "t3-code": false, "claude-code": true, codex: true, "copilot-cli": true, antigravity: true },
      }),
    ).toBe(false);
    expect(t3InMenus({ providers: [] })).toBe(false);
  });
});
