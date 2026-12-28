import { type MachineProviders, mcpServersIn, type ProviderStatus, type SailPlace } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { mcpProviderSelect } from "../providers.logic";
import { ANY_PLACE, automationPlaces, mergeMachineEntries, orderMachines, userMcpOver } from "./machineProviders.logic";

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

describe("the user's own MCP servers over machines", () => {
  const on = [
    { id: "claude-code" as const, enabled: true },
    { id: "codex" as const, enabled: true },
    { id: "antigravity" as const, enabled: false },
  ];
  const lists = (id: string, value: Record<string, string[] | null>) =>
    machine(id, { report: { userMcp: { ok: true, value, readAt: AT } } });
  const both = ["jira", "github"];
  const only = (id: string) => ({ machines: [id], any: false });

  it("takes no provider for having servers that are on different machines", () => {
    const reports = [lists("a", { codex: ["jira"], "claude-code": both }), lists("b", { codex: ["github"] })];
    const over = userMcpOver(on, reports, both, ANY_PLACE);
    expect(mcpServersIn(over.lists.codex, both)).toBe("lacks");
    expect(mcpServersIn(over.lists["claude-code"], both)).toBe("all");
    expect(Object.keys(over.lists)).toEqual(["claude-code", "codex"]);
    expect(over.pinned).toEqual([]);
  });

  it("reads only the machines the work is bound to, each on its own", () => {
    const reports = [lists("a", { codex: both }), lists("b", { codex: [] }), machine("c")];
    const bound = userMcpOver(on, reports, both, only("b"));
    expect(bound.lists.codex).toEqual([]);
    expect(bound.pinned).toEqual([{ machine: "b", lists: { "claude-code": null, codex: [] } }]);
    // One that hasn't said, or has left, is unknown rather than lacking.
    expect(userMcpOver(on, reports, both, only("c")).lists.codex).toBeNull();
    expect(userMcpOver(on, reports, both, only("gone"))).toMatchObject({ lists: { codex: null }, pinned: [] });
  });

  it("looks only at the machines a schedule's list lets it pick", () => {
    const place = (over: Partial<SailPlace>) =>
      ({ automation: "custom:x", on: true, any: true, machineId: "a", ...over }) as SailPlace;
    const reports = [
      lists("a", { codex: [], "claude-code": [] }),
      lists("b", { codex: [], "claude-code": [] }),
      lists("laptop", { codex: both, "claude-code": [] }),
    ];
    const warned = (...places: SailPlace[]) =>
      mcpProviderSelect({ providers: on }, null, userMcpOver(on, reports, both, automationPlaces(places, "custom:x")))
        .warning;
    expect(automationPlaces([place({ among: ["a", "b"] })], "custom:x")).toEqual({
      machines: [],
      any: true,
      among: ["a", "b"],
    });
    expect(warned(place({ among: ["a", "b"] }))).toContain("on a machine it can run on");
    expect(warned(place({ among: ["b", "laptop"] }))).toBeNull();
    // Another project's runs go to any machine, or to a list with one that has them.
    expect(warned(place({ among: ["a"] }), place({}))).toBeNull();
    expect(warned(place({ among: ["a"] }), place({ among: ["laptop"] }))).toBeNull();
    // Every machine on it was removed: nothing is known of where it goes.
    expect(warned(place({ machineId: null, among: [] }))).toBeNull();
  });

  it("binds a schedule to the machines of the projects it is on in, beside those on Any machine", () => {
    const place = (over: Partial<SailPlace>) =>
      ({ automation: "custom:x", on: true, any: false, machineId: null, ...over }) as SailPlace;
    const a = place({ machineId: "a" });
    const others = [place({ machineId: "b", on: false }), place({ machineId: "c", automation: "custom:y" })];
    expect(automationPlaces([a, place({ machineId: "a" }), ...others], "custom:x")).toEqual(only("a"));
    const mixed = [a, place({ machineId: "b", any: true })];
    expect(automationPlaces(mixed, "custom:x")).toEqual({ machines: ["a"], any: true });
    const wait = { reason: "left-out" as const, detail: "Its folder is on b" };
    const leftOut = place({ machineId: "b", any: false, wait });
    expect(automationPlaces([place({ machineId: "a", any: false }), leftOut], "custom:x")).toEqual(only("a"));
    expect(automationPlaces([place({}), ...others], "custom:x")).toEqual(ANY_PLACE);

    // One project is bound to a, which lacks what b has for the other.
    const reports = [lists("a", { "claude-code": [], codex: [] }), lists("b", { "claude-code": both, codex: [] })];
    const over = userMcpOver(on, reports, both, automationPlaces(mixed, "custom:x"));
    expect(mcpServersIn(over.lists["claude-code"], both)).toBe("all");
    expect(mcpProviderSelect({ providers: on }, null, over).warning).toContain("on a (looked in");
    // And none has them for the project on Any machine, while a does for its own.
    const bare = { ...over, lists: { "claude-code": [], codex: [] }, pinned: [{ machine: "a", lists: over.lists }] };
    expect(mcpProviderSelect({ providers: on }, null, bare).warning).toContain("on one machine");
  });
});
