import type { MachineProviders, ProviderStatus } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { mergeMachineEntries, orderMachines } from "./machineProviders.logic";

const AT = "2026-12-17T08:00:00.000Z";

const codex = {
  id: "codex",
  cli: { found: true, path: "/usr/bin/codex", version: "codex-cli 0.80.1" },
  mcp: { registered: true, name: "board", scope: null, connected: null, detail: null },
  t3: null,
  models: { count: 4, error: null },
} as ProviderStatus;

function machine(id: string, over: Partial<MachineProviders> = {}): MachineProviders {
  return {
    machine: { id, instanceId: `inst-${id}`, name: id },
    state: "live",
    error: null,
    lastSeenAt: null,
    cliPaths: {},
    report: {
      providers: {
        ok: true,
        value: { mcpUrl: "http://127.0.0.1:4318/mcp", checkedAt: AT, providers: [codex] },
        readAt: AT,
      },
    },
    ...over,
  };
}

describe("orderMachines", () => {
  it("puts this computer first and keeps the Fleet's order for the rest", () => {
    const list = [machine("a"), machine("b"), machine("c")];
    expect(orderMachines(list, "inst-b").map((m) => m.machine.id)).toEqual(["b", "a", "c"]);
    expect(orderMachines(list, null).map((m) => m.machine.id)).toEqual(["a", "b", "c"]);
  });
});

describe("mergeMachineEntries", () => {
  it("puts a fresh answer in place, keeping the parts it didn't carry", () => {
    const limits = { ok: false as const, error: "no limits", readAt: AT };
    const cached = [machine("a", { report: { ...machine("a").report, limits } }), machine("b")];
    const fresh = machine("a", { state: "unanswered", error: "timed out", report: {} });
    const merged = mergeMachineEntries(cached, [fresh]);
    expect(merged[0]).toMatchObject({ state: "unanswered", error: "timed out" });
    expect(merged[0]!.report.limits).toEqual(limits);
    expect(merged[0]!.report.providers).toEqual(cached[0]!.report.providers);
    expect(merged[1]).toBe(cached[1]);
  });
});
