import { randomUUID } from "node:crypto";
import { customAutomationKey, mcpServersIn, type AgentHarness, type ModelChoice } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createTestHarness } from "../../test/harness.ts";
import { automationMcp, readyMcpProviders } from "./userMcp.ts";
import { pickForWork, type WorkFleet } from "./workWait.ts";

// Which machine and provider run a custom automation whose tools name the user's own MCP servers (ADR 0022).

const READY: WorkFleet = { waitFor: () => null, can: () => true, reading: () => null };

function setup(mcpProvider?: AgentHarness, model?: ModelChoice, allowedTools = ["mcp__linear__list_issues"]) {
  const { services: s } = createTestHarness();
  s.settings.update({
    providers: [
      { id: "claude-code", enabled: true, cliPath: null },
      { id: "codex", enabled: true, cliPath: null },
    ],
  });
  const project = s.projects.create({ title: "App", repository: "github.com/acme/app" });
  const custom = s.customAutomations.create({
    name: "Triage",
    trigger: { kind: "schedule", schedule: { kind: "weekly", days: [1], time: "09:00" } },
    action: {
      kind: "agent",
      prompt: "Triage the new defects",
      allowedTools,
      ...(mcpProvider ? { mcpProvider } : {}),
      ...(model ? { model } : {}),
    },
  });
  const machine = (name: string, lists?: Partial<Record<AgentHarness, string[]>>) => {
    const { id } = s.fleet.add({ instanceId: randomUUID(), name, routes: [{ kind: "socket", deviceId: name }] });
    if (lists) s.fleet.storeReport(id, { userMcp: { ok: true, value: lists, readAt: new Date().toISOString() } });
    return id;
  };
  const automation = customAutomationKey(custom.id);
  const pick = (fleet = READY, needsAgent = true) =>
    pickForWork(s, fleet, project.id, needsAgent, new Date(), automation).machineId;
  return { s, automation, machine, pick };
}

describe("an automation whose tools name one of the user's MCP servers", () => {
  it("goes to the machine that has the server, on Any machine", () => {
    const { machine, pick } = setup();
    machine("alpha", { "claude-code": ["github"], codex: [] });
    machine("beta");
    const has = machine("gamma", { "claude-code": [], codex: ["linear"] });
    expect(pick()).toBe(has);
  });

  it("goes where the first provider on the Providers page has the server, whichever was switched on first", () => {
    const { s, machine, pick } = setup();
    s.settings.update({
      providers: [
        { id: "codex", enabled: true, cliPath: null },
        { id: "claude-code", enabled: true, cliPath: null },
      ],
    });
    const codex = machine("alpha", { "claude-code": [], codex: ["linear"] });
    // The least busy, and the first in the list: only what tells machines of one provider apart.
    const readings: WorkFleet = {
      ...READY,
      reading: (id) =>
        ({ ageMs: 0, reading: { freeSlots: id === codex ? 9 : 1 } }) as unknown as ReturnType<WorkFleet["reading"]>,
    };
    expect(pick(readings)).toBe(codex);
    const claude = machine("beta", { "claude-code": ["linear"], codex: ["linear"] });
    expect(pick(readings)).toBe(claude);
    // Of machines that haven't said, the same.
    const unsure = setup();
    unsure.machine("alpha", { "claude-code": [] });
    const first = unsure.machine("beta");
    expect(unsure.pick()).toBe(first);
  });

  it("prefers one that hasn't said to one that lacks it, but still runs where it is lacking", () => {
    const { machine, pick } = setup();
    const lacks = machine("alpha", { "claude-code": ["github"], codex: [] });
    // Its project's own files may name the server, which no machine lists.
    expect(pick()).toBe(lacks);
    const unsaid = machine("beta");
    expect(pick()).toBe(unsaid);
  });

  it("looks only in the provider the automation picked", () => {
    const { machine, pick } = setup("codex");
    machine("alpha", { "claude-code": ["linear"], codex: [] });
    const has = machine("beta", { "claude-code": [], codex: ["linear"] });
    expect(pick()).toBe(has);
  });

  it("looks only in the provider of a model typed for one: the action's, or the automation's Model setting", () => {
    const opus = { provider: "claude-code", model: "opus" } as const;
    const typed = setup(undefined, opus);
    typed.machine("alpha", { "claude-code": [], codex: ["linear"] });
    const has = typed.machine("beta", { "claude-code": ["linear"], codex: [] });
    expect(typed.pick()).toBe(has);

    const set = setup();
    set.s.sail.setScope("board", null, set.automation, { config: { modelChoice: opus } });
    set.machine("alpha", { "claude-code": [], codex: ["linear"] });
    const there = set.machine("beta", { "claude-code": ["linear"], codex: [] });
    expect(set.pick()).toBe(there);
  });

  it("goes to another machine while the one that has it can't take it", () => {
    const { machine, pick } = setup();
    const has = machine("alpha", { "claude-code": ["linear"], codex: [] });
    const other = machine("beta", { "claude-code": [], codex: [] });
    const away: WorkFleet = {
      ...READY,
      waitFor: (id) => (id === has ? { reason: "offline", detail: "alpha is offline" } : null),
    };
    expect(pick(away)).toBe(other);
  });

  it("counts only a provider that works on the machine: one signed out there would fail the run", () => {
    const { s, machine, pick } = setup();
    // The first provider has the server on both, but is signed out on alpha, which is ready through Codex alone.
    const mixed = machine("alpha", { "claude-code": ["linear"], codex: [] });
    const good = machine("beta", { "claude-code": ["linear"], codex: [] });
    const signedOut =
      (at: string, out: AgentHarness): WorkFleet["waitFor"] =>
      (id, _project, providers = ["claude-code", "codex"]) =>
        id === at && providers.every((p) => p === out) ? { reason: "signed-out", detail: "Signed out" } : null;
    const fleet: WorkFleet = { ...READY, waitFor: signedOut(mixed, "claude-code") };
    expect(pick(fleet)).toBe(good);
    expect(readyMcpProviders(s, fleet, mixed)).toEqual(["codex"]);
    expect(readyMcpProviders(s, fleet, good)).toEqual(["claude-code", "codex"]);
    // With the server in Codex there too, alpha can run it.
    const both = setup();
    const second = both.machine("alpha", { "claude-code": ["linear"], codex: ["linear"] });
    both.machine("beta", { "claude-code": [], codex: [] });
    const there: WorkFleet = { ...READY, waitFor: signedOut(second, "claude-code") };
    expect(both.pick(there)).toBe(second);
  });

  it("never adds up what several machines have, as a run goes to one", () => {
    const { s, automation, machine } = setup(undefined, undefined, ["mcp__linear__list_issues", "mcp__github__get_pr"]);
    machine("alpha", { "claude-code": ["linear"], codex: ["github", "linear"] });
    machine("beta", { "claude-code": ["github"], codex: [] });
    const { userMcp } = automationMcp(s, automation);
    expect(mcpServersIn(userMcp!.lists["claude-code"], userMcp!.servers)).toBe("lacks");
    expect(mcpServersIn(userMcp!.lists.codex, userMcp!.servers)).toBe("all");
  });

  it("says which provider has it on any machine, for the checks of what each machine needs", () => {
    const { s, automation, machine } = setup();
    machine("alpha", { "claude-code": [], codex: [] });
    machine("beta", { codex: ["linear"] });
    expect(automationMcp(s, automation)).toEqual({
      // Beta hasn't said what Claude Code has there.
      userMcp: { servers: ["linear"], lists: { "claude-code": null, codex: ["linear"] } },
    });
    expect(automationMcp(s, "review-prs")).toEqual({});
    const picked = setup("codex");
    expect(automationMcp(picked.s, picked.automation)).toMatchObject({ mcpProvider: { provider: "codex" } });
  });
});
