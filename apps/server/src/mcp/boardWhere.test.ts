import type { PairedBoard } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { boardWhere } from "./shared.ts";

type Where = Parameters<typeof boardWhere>[0];

/** A runner as get_task's Board line sees it: the board it connects out to, and the ones paired with it. */
function runner({ outward, paired }: { outward?: PairedBoard | null; paired?: PairedBoard[] }): Where {
  return {
    ctx: {
      config: { role: "runner" },
      ...(outward === undefined ? {} : { outward: { board: () => outward } }),
    },
    services: {
      settings: { get: () => ({ machineName: "engine" }) },
      fleetAuth: { pairings: () => (paired ?? []).map((board) => ({ board })) },
    },
  } as unknown as Where;
}

const cortex = { instanceId: "00000000-0000-4000-8000-000000000001", name: "Cortex" };
const desk = { instanceId: "00000000-0000-4000-8000-000000000002", name: "desk" };

describe("boardWhere on a runner", () => {
  it("names the board it connects out to, as every runner of a Cortex does", () => {
    expect(boardWhere(runner({ outward: cortex }))).toBe(
      'Board: "Cortex", which handed the task to this machine (engine)',
    );
  });

  it("names a paired board when it connects out to none", () => {
    expect(boardWhere(runner({ outward: null, paired: [desk] }))).toBe(
      'Board: "desk", which handed the task to this machine (engine)',
    );
    expect(boardWhere(runner({ paired: [desk] }))).toContain('"desk"');
  });

  it("says the board it works for when it knows none by name", () => {
    expect(boardWhere(runner({}))).toBe(
      "Board: the board this machine works for, which handed the task to this machine (engine)",
    );
  });
});
