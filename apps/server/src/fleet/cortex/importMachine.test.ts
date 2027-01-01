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
});
