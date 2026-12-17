import type { MachineProviders, ProviderStatus } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  machineCardState,
  machineProviderRows,
  mergeMachineEntries,
  orderMachines,
  providersError,
} from "./machineProviders.logic";

const AT = "2026-12-17T08:00:00.000Z";

const codex: ProviderStatus = {
  id: "codex",
  cli: { found: true, path: "/usr/bin/codex", version: "codex-cli 0.80.1" },
  mcp: {
    registered: true,
    name: "board",
    scope: null,
    connected: null,
    detail: null,
  },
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
        value: {
          mcpUrl: "http://127.0.0.1:4318/mcp",
          checkedAt: AT,
          providers: [codex],
        },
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

describe("machineCardState", () => {
  it("says a live machine is online, and when it was read", () => {
    const state = machineCardState(machine("a"));
    expect(state).toMatchObject({
      tone: "success",
      label: "Online",
      rescanBlocked: null,
      empty: false,
    });
    expect(state.line).toMatch(/^Read /);
  });

  it("keeps an offline machine's last report, with Rescan off", () => {
    const state = machineCardState(machine("a", { state: "offline", lastSeenAt: AT }));
    expect(state.label).toBe("Offline");
    expect(state.line).toMatch(/^Offline since .*\. Last report .*\.$/);
    expect(state.rescanBlocked).toBe("a isn't connected");
    expect(state.empty).toBe(false);
  });

  it("says why a machine didn't answer", () => {
    const state = machineCardState(
      machine("a", {
        state: "unanswered",
        error: "a didn't answer: timed out.",
      }),
    );
    expect(state).toMatchObject({
      tone: "warning",
      label: "Didn't answer",
      rescanBlocked: null,
    });
    expect(state.line).toMatch(/^a didn't answer: timed out\. Last report/);
  });

  it("asks for an update, and has nothing to rescan until then", () => {
    const state = machineCardState(
      machine("a", {
        state: "needsUpdate",
        error: "update it first",
        report: {},
      }),
    );
    expect(state).toMatchObject({
      label: "Needs an update",
      line: "update it first",
      empty: true,
    });
    expect(state.rescanBlocked).not.toBeNull();
  });

  it("is empty for a machine that never reported", () => {
    expect(machineCardState(machine("a", { report: {} }))).toMatchObject({
      empty: true,
      line: "No report yet.",
    });
  });
});

describe("machineProviderRows", () => {
  const providers = [
    { id: "codex" as const, enabled: true },
    { id: "claude-code" as const, enabled: true },
    { id: "copilot-cli" as const, enabled: false },
  ];

  it("lists the board's switched-on providers with what the machine found, and its own CLI path", () => {
    const rows = machineProviderRows(
      machine("a", {
        cliPaths: { codex: "/opt/codex" },
        report: {
          ...machine("a").report,
          userMcp: {
            ok: true,
            value: { codex: ["jira"], "claude-code": null },
            readAt: AT,
          },
        },
      }),
      providers,
    );
    expect(rows.map((r) => r.id).sort()).toEqual(["claude-code", "codex"]);
    const codexRow = rows.find((r) => r.id === "codex")!;
    expect(codexRow).toMatchObject({
      cliPath: "/opt/codex",
      ownMcp: ["jira"],
      dot: { tone: "success" },
    });
    // Not in the machine's report: listed, without a status.
    const claude = rows.find((r) => r.id === "claude-code")!;
    expect(claude).toMatchObject({
      status: null,
      cliPath: "",
      ownMcp: null,
      dot: { label: "Not read yet" },
    });
    expect(rows.some((r) => r.id === "copilot-cli")).toBe(false);
  });

  it("says a provider couldn't be read when the machine's providers part failed", () => {
    const failed = machine("a", {
      report: { providers: { ok: false, error: "spawn failed", readAt: AT } },
    });
    expect(machineProviderRows(failed, providers)[0]!.dot.label).toBe("Couldn't read");
    expect(providersError(failed)).toBe("spawn failed");
    expect(providersError(machine("a"))).toBeNull();
  });
});

describe("mergeMachineEntries", () => {
  it("puts a fresh answer in place, keeping the parts it didn't carry", () => {
    const limits = { ok: false as const, error: "no limits", readAt: AT };
    const cached = [machine("a", { report: { ...machine("a").report, limits } }), machine("b")];
    const fresh = machine("a", {
      state: "unanswered",
      error: "timed out",
      report: {},
    });
    const merged = mergeMachineEntries(cached, [fresh]);
    expect(merged[0]).toMatchObject({
      state: "unanswered",
      error: "timed out",
    });
    expect(merged[0]!.report.limits).toEqual(limits);
    expect(merged[0]!.report.providers).toEqual(cached[0]!.report.providers);
    expect(merged[1]).toBe(cached[1]);
  });
});
