import type { PairedBoard } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { boardWhere } from "./shared.ts";

type Where = Parameters<typeof boardWhere>[0];

/** A runner as get_task's Board line sees it: the board it connects out to. */
function runner({ outward }: { outward?: PairedBoard | null }): Where {
  return {
    ctx: {
      config: { role: "runner" },
      ...(outward === undefined ? {} : { outward: { board: () => outward } }),
    },
    services: {
      settings: { get: () => ({ machineName: "engine" }) },
    },
  } as unknown as Where;
}

const cortex = { instanceId: "00000000-0000-4000-8000-000000000001", name: "Cortex" };

describe("boardWhere on a runner", () => {
  it("names the board it connects out to, as every runner of a Cortex does", () => {
    expect(boardWhere(runner({ outward: cortex }))).toBe(
      'Board: "Cortex", which handed the task to this machine (engine)',
    );
  });

  it("says the board it works for when it knows none by name", () => {
    expect(boardWhere(runner({}))).toBe(
      "Board: the board this machine works for, which handed the task to this machine (engine)",
    );
  });
});
