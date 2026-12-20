import type { MachineWait, ProviderId } from "@repo/contracts";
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
  /** The providers signed in there. */
  signedIn?: ProviderId[];
  wait?: MachineWait | null;
}

function world(machines: FakeMachine[]) {
  const byId = new Map(machines.map((m) => [m.id, m]));
  const services = {
    fleet: {
      list: () => machines.map(({ id, name }) => ({ id, name })),
      alwaysOn: () => true,
      report: (id: string) => {
        const servers = byId.get(id)!.servers;
        return servers ? { userMcp: { ok: true, value: { "claude-code": servers } } } : {};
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

const need = { machineId: null, provider: "claude-code", servers: ["linear"] } as const;

describe("pickImportMachine on Any", () => {
  it("takes a machine whose CLI has the servers before one that hasn't said", () => {
    const { services, fleet } = world([
      { id: "a", name: "alpha" },
      { id: "b", name: "beta", servers: ["linear"] },
    ]);
    expect(pickImportMachine(services, fleet, need)).toEqual({ machineId: "b", name: "beta" });
  });

  it("falls back to one that hasn't said, never to one known to lack them", () => {
    const { services, fleet } = world([
      { id: "a", name: "alpha", servers: ["github"] },
      { id: "b", name: "beta" },
    ]);
    expect(pickImportMachine(services, fleet, need)).toEqual({ machineId: "b", name: "beta" });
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
    expect(pickImportMachine(services, fleet, need)).toEqual({ machineId: "b", name: "beta" });
    const summarise = { machineId: null, provider: "claude-code", servers: [] } as const;
    const { services: one, fleet: alone } = world([{ id: "a", name: "alpha", signedIn: ["codex"] }]);
    expect(pickImportMachine(one, alone, summarise)).toEqual({
      machineId: null,
      reason: "No agent is signed in on alpha",
      waits: true,
    });
  });

  it("goes back to the machine it was sent to before a restart, and waits for it a while", () => {
    const offline = { reason: "offline", detail: "beta is offline" } as const;
    const previous = (waitFor: boolean) => ({ ...need, previous: { machineId: "b", waitFor } });
    const { services, fleet } = world([
      { id: "a", name: "alpha", servers: ["linear"] },
      { id: "b", name: "beta" },
    ]);
    expect(pickImportMachine(services, fleet, previous(true))).toEqual({ machineId: "b", name: "beta" });
    const away = world([
      { id: "a", name: "alpha", servers: ["linear"] },
      { id: "b", name: "beta", wait: offline },
    ]);
    expect(pickImportMachine(away.services, away.fleet, previous(true))).toEqual({
      machineId: null,
      reason: "it was sent to beta before the board restarted and may still be running there, but beta is offline",
      waits: true,
    });
    expect(pickImportMachine(away.services, away.fleet, previous(false))).toEqual({ machineId: "a", name: "alpha" });
  });
});
