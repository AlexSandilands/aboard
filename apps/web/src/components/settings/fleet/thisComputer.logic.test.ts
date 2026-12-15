import type { DesktopBridge, DesktopThisComputer, Machine } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { thisComputerBridgeOf, thisComputerView } from "./thisComputer.logic";

const ID = "3f0c7c1e-5f43-4b8e-9d1a-2f4f7d1b9a10";
const computer = (over: Partial<DesktopThisComputer> = {}): DesktopThisComputer => ({
  status: "ok",
  instanceId: ID,
  name: "bridge",
  board: null,
  notConnected: null,
  error: null,
  ...over,
});
const machine = (instanceId: string) => ({ id: "m1", instanceId, name: "bridge" }) as Machine;
const elsewhere = { name: "desk", instanceId: "8d7c2b6e-4a1f-4c3e-9b2d-1e0f9a8b7c6d" };

describe("thisComputerView", () => {
  it("offers to join when the runner works for no board", () => {
    expect(thisComputerView(computer(), [machine("other")], false)).toEqual({ kind: "offer" });
  });

  it("is here once this Fleet lists the runner's install, whatever it calls the board", () => {
    const view = thisComputerView(computer({ board: elsewhere }), [machine(ID)], false);
    expect(view).toMatchObject({ kind: "here", machine: { instanceId: ID } });
  });

  it("is joining between the join and the Fleet listing it", () => {
    expect(thisComputerView(computer({ board: elsewhere }), [], true)).toEqual({ kind: "joining" });
  });

  it("works for another board when it has one and isn't listed here", () => {
    expect(thisComputerView(computer({ board: elsewhere }), [], false)).toEqual({ kind: "elsewhere", board: "desk" });
  });

  it("says why when this computer's server isn't running", () => {
    expect(thisComputerView(computer({ status: "stopped", error: "Port taken." }), [], false)).toEqual({
      kind: "stopped",
      error: "Port taken.",
    });
  });
});

describe("thisComputerBridgeOf", () => {
  it("needs both methods: a shell from before them shows no row", () => {
    expect(thisComputerBridgeOf(null)).toBeNull();
    expect(thisComputerBridgeOf({ getThisComputer: async () => computer() } as unknown as DesktopBridge)).toBeNull();
    const both = { getThisComputer: async () => computer(), useThisComputer: async () => ({ outcome: "declined" }) };
    expect(thisComputerBridgeOf(both as unknown as DesktopBridge)).not.toBeNull();
  });
});
