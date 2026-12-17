import { pickMachine, type AgentHarness } from "@repo/contracts";
import type { Services } from "../../services/types.ts";
import { operationCandidates, type OperationFleet } from "./operationMachine.ts";

// Which machine runs an import's agent (docs/features/issue-import.md#on-a-machine): the one its ticket system names,
// waited for while it can't take it, or any that can, as for any task-less operation (operationMachine.ts). On Any, a
// machine whose CLI has the MCP servers the system's import tools name, as it last said (its `userMcp` report), goes
// before one that doesn't.

export interface ImportMachineNeed {
  /** The machine named for it (a ticket system's Import machine); null for any. */
  machineId: string | null;
  /** The provider that runs it, whose MCP servers count. */
  provider: AgentHarness;
  /** The MCP servers its tools name, by the keys tool rules use. */
  servers: readonly string[];
}

export type ImportMachinePick =
  | { machineId: string; name: string }
  /** `waits` while one may take it later; not when the machine named for it is gone. */
  | { machineId: null; reason: string; waits: boolean };

/** Whether the machine said its CLI for `provider` has every one of `servers`. */
function hasServers(services: Services, machineId: string, provider: AgentHarness, servers: readonly string[]) {
  const listed = services.fleet.report(machineId).userMcp;
  const list = listed?.ok ? listed.value[provider] : null;
  return Boolean(list) && servers.every((server) => list!.includes(server));
}

export function pickImportMachine(
  services: Services,
  fleet: OperationFleet,
  need: ImportMachineNeed,
  now = new Date(),
): ImportMachinePick {
  const candidates = operationCandidates(services, fleet, { capability: "imports", agent: true }, now);
  if (need.machineId) {
    const named = candidates.find((c) => c.id === need.machineId);
    if (!named) {
      return {
        machineId: null,
        reason: "the machine chosen to import its tickets isn't one of your machines any more",
        waits: false,
      };
    }
    if (named.wait) return { machineId: null, reason: named.wait.detail, waits: true };
    return { machineId: named.id, name: named.name };
  }
  const ready = candidates.filter((c) => hasServers(services, c.id, need.provider, need.servers));
  const pick = pickMachine(ready.some((c) => !c.wait) ? ready : candidates);
  return pick.machineId === null
    ? { machineId: null, reason: pick.reason, waits: true }
    : { machineId: pick.machineId, name: pick.name };
}
