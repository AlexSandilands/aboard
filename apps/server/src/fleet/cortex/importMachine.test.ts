import type { MachineWait, ProviderId, TakesWork } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import type { Services } from "../../services/types.ts";
import { pickImportMachine } from "./importMachine.ts";
import type { OperationFleet } from "./operationMachine.ts";

// Which machine an import's agent runs on, on Any: one whose CLI has the import tools' MCP servers first, never one
// known to lack them, and only where the import's own provider is signed in.

interface FakeMachine {
  id: string;
  name: string;
  /** Its CLI's MCP servers for Claude Code, as it last said; absent when it hasn't. */
  servers?: string[];
  /** The same for Codex. */
  codex?: string[];
  /** The providers signed in there. */
  signedIn?: ProviderId[];
  wait?: MachineWait | null;
  /** Its Takes new work; `yes` unless said. */
  takesWork?: TakesWork;
}

function world(machines: FakeMachine[]) {
  const byId = new Map(machines.map((m) => [m.id, m]));
  const services = {
    fleet: {
      list: () => machines.map(({ id, name }) => ({ id, name })),
      takesWork: (id: string) => byId.get(id)!.takesWork ?? "yes",
      alwaysOn: () => true,
      report: (id: string) => {
        const { servers, codex } = byId.get(id)!;
        const value = { ...(servers ? { "claude-code": servers } : {}), ...(codex ? { codex } : {}) };
        return servers || codex ? { userMcp: { ok: true, value } } : {};
      },
    },
  } as unknown as Services;
  const fleet: OperationFleet = {
    waitFor: (id, _project, providers) => {
      const m = byId.get(id)!;
      if (m.wait) return m.wait;
      const signedIn = m.signedIn ?? ["claude-code", "codex"];
      if (providers && !providers.some((p) => signedIn.includes(p))) {
        return { reason: "signed-out", detail: `No agent is signed in on ${m.name}` };
      }
      return null;
    },
    can: () => true,
    reading: () => null,
  };
  return { services, fleet };
}

const need = { machineId: null, providers: ["claude-code"], servers: ["linear"] } as const;

describe("pickImportMachine on Any", () => {
  it("takes a machine whose CLI has the servers before one that hasn't said", () => {
    const { services, fleet } = world([
      { id: "a", name: "alpha" },
      { id: "b", name: "beta", servers: ["linear"] },
    ]);
    expect(pickImportMachine(services, fleet, need)).toEqual({ machineId: "b", name: "beta", provider: "claude-code" });
  });

  it("falls back to one that hasn't said, never to one known to lack them", () => {
    const { services, fleet } = world([
      { id: "a", name: "alpha", servers: ["github"] },
      { id: "b", name: "beta" },
    ]);
    expect(pickImportMachine(services, fleet, need)).toEqual({ machineId: "b", name: "beta", provider: "claude-code" });
  });

  it("waits rather than send the job to machines that lack the servers", () => {
    const { services, fleet } = world([{ id: "a", name: "alpha", servers: ["github"] }]);
    expect(pickImportMachine(services, fleet, need)).toEqual({
      machineId: null,
      reason: "alpha doesn't have the MCP servers its import tools name (linear)",
      waits: true,
    });
  });

  it("passes over a machine where the import's provider isn't signed in, though another is", () => {
    const { services, fleet } = world([
      { id: "a", name: "alpha", servers: ["linear"], signedIn: ["codex"] },
      { id: "b", name: "beta", servers: ["linear"] },
    ]);
    expect(pickImportMachine(services, fleet, need)).toEqual({ machineId: "b", name: "beta", provider: "claude-code" });
    const summarise = { machineId: null, providers: ["claude-code"], servers: [] } as const;
    const { services: one, fleet: alone } = world([{ id: "a", name: "alpha", signedIn: ["codex"] }]);
    expect(pickImportMachine(one, alone, summarise)).toEqual({
      machineId: null,
      reason: "No agent is signed in on alpha",
      waits: true,
    });
  });

  it("sends one to a machine that only takes what it is picked for once the ticket system names it", () => {
    const { services, fleet } = world([{ id: "a", name: "alpha", servers: ["linear"], takesWork: "picked" }]);
    expect(pickImportMachine(services, fleet, need)).toEqual({
      machineId: null,
      reason: "alpha only takes tasks you pick it for",
      waits: true,
    });
    expect(pickImportMachine(services, fleet, { ...need, machineId: "a" })).toMatchObject({ machineId: "a" });
    const previous = { machineId: "a", waitFor: false };
    expect(pickImportMachine(services, fleet, { ...need, previous })).toMatchObject({ machineId: "a" });
  });

  it("goes back to the machine it was sent to before a restart, and waits for it a while", () => {
    const offline = { reason: "offline", detail: "beta is offline" } as const;
    const previous = (waitFor: boolean) => ({ ...need, previous: { machineId: "b", waitFor } });
    const { services, fleet } = world([
      { id: "a", name: "alpha", servers: ["linear"] },
      { id: "b", name: "beta" },
    ]);
    expect(pickImportMachine(services, fleet, previous(true))).toEqual({
      machineId: "b",
      name: "beta",
      provider: "claude-code",
    });
    const away = world([
      { id: "a", name: "alpha", servers: ["linear"] },
      { id: "b", name: "beta", wait: offline },
    ]);
    expect(pickImportMachine(away.services, away.fleet, previous(true))).toEqual({
      machineId: null,
      reason: "it was sent to beta before the board restarted and may still be running there, but beta is offline",
      waits: true,
    });
    expect(pickImportMachine(away.services, away.fleet, previous(false))).toEqual({
      machineId: "a",
      name: "alpha",
      provider: "claude-code",
    });
  });

  describe("with no provider picked", () => {
    const either = { ...need, providers: ["claude-code", "codex"] } as const;

    it("takes the provider and the machine that have the servers, over a provider earlier in the list", () => {
      const { services, fleet } = world([
        { id: "a", name: "alpha", servers: ["github"], codex: [] },
        { id: "b", name: "beta", servers: [], codex: ["linear"] },
      ]);
      expect(pickImportMachine(services, fleet, either)).toEqual({ machineId: "b", name: "beta", provider: "codex" });
    });

    it("takes the first provider on the Providers page when both have them", () => {
      const { services, fleet } = world([{ id: "a", name: "alpha", servers: ["linear"], codex: ["linear"] }]);
      expect(pickImportMachine(services, fleet, either)).toMatchObject({ provider: "claude-code" });
      const reversed = { ...either, providers: ["codex", "claude-code"] as const };
      expect(pickImportMachine(services, fleet, reversed)).toMatchObject({ provider: "codex" });
    });

    it("waits, naming the servers, when no provider on any machine has them", () => {
      const { services, fleet } = world([
        { id: "a", name: "alpha", servers: ["github"], codex: [] },
        { id: "b", name: "beta", servers: [], codex: [] },
      ]);
      expect(pickImportMachine(services, fleet, either)).toEqual({
        machineId: null,
        reason: "alpha, beta don't have the MCP servers its import tools name (linear)",
        waits: true,
      });
    });

    it("on a named machine, takes the provider there that has them, and waits for that one", () => {
      const machine = { id: "a", name: "alpha", servers: ["github"], codex: ["linear"] };
      const on = { ...either, machineId: "a" };
      const ready = world([machine]);
      expect(pickImportMachine(ready.services, ready.fleet, on)).toMatchObject({ machineId: "a", provider: "codex" });
      const signedOut = world([{ ...machine, signedIn: ["claude-code"] }]);
      expect(pickImportMachine(signedOut.services, signedOut.fleet, on)).toMatchObject({
        machineId: null,
        waits: true,
      });
      // With neither having them, it goes there and the machine says which server is missing.
      const lacking = world([{ ...machine, codex: [] }]);
      expect(pickImportMachine(lacking.services, lacking.fleet, on)).toMatchObject({ machineId: "a" });
    });
  });
});
