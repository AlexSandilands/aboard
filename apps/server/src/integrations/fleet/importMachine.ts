import { pickMachine, type AgentHarness } from "@repo/contracts";
import type { Services } from "../../services/types.ts";
import { operationCandidates, type OperationFleet } from "./operationMachine.ts";

// Which machine runs an import's agent (docs/features/issue-import.md#on-a-machine): the one its ticket system names,
// waited for while it can't take it, or any that can, as for any task-less operation (operationMachine.ts). On Any, a
// machine whose CLI has the MCP servers the system's import tools name, as it last said (its `userMcp` report), goes
// before one that hasn't said, and one that said it lacks them is never tried. The import's own provider must be
// signed in there.

export interface ImportMachineNeed {
  /** The machine named for it (a ticket system's Import machine); null for any. */
  machineId: string | null;
  /** The provider that runs it, whose MCP servers count. */
  provider: AgentHarness;
  /** The MCP servers its tools name, by the keys tool rules use. */
  servers: readonly string[];
  /**
   * On Any: the machine it was sent to before the board restarted, which may still be running it. It goes there again
   * whenever that machine can take it, so the job there is joined; `waitFor` holds it for that machine meanwhile.
   */
  previous?: { machineId: string; waitFor: boolean };
}

export type ImportMachinePick =
  | { machineId: string; name: string }
  /** `waits` while one may take it later; not when the machine named for it is gone. */
  | { machineId: null; reason: string; waits: boolean };

/**
 * What the machine said its CLI for `provider` has of `servers`: all of them, not all, or `unknown` when it hasn't said
 * (an older runner, a list it couldn't read).
 */
function serversOn(
  services: Services,
  machineId: string,
  provider: AgentHarness,
  servers: readonly string[],
): "all" | "lacks" | "unknown" {
  if (servers.length === 0) return "all";
  const listed = services.fleet.report(machineId).userMcp;
  const list = listed?.ok ? listed.value[provider] : null;
  if (!list) return "unknown";
  return servers.every((server) => list.includes(server)) ? "all" : "lacks";
}

export function pickImportMachine(
  services: Services,
  fleet: OperationFleet,
  need: ImportMachineNeed,
  now = new Date(),
): ImportMachinePick {
  // Its agent runs with the import's own provider, which must be signed in there: another working is no help.
  const candidates = operationCandidates(
    services,
    fleet,
    { capability: "imports", agent: true, provider: need.provider },
    now,
  );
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
  const before = need.previous && candidates.find((c) => c.id === need.previous!.machineId);
  if (before && !before.wait) return { machineId: before.id, name: before.name };
  if (before?.wait && need.previous!.waitFor) {
    return {
      machineId: null,
      reason: `it was sent to ${before.name} before the board restarted and may still be running there, but ${before.wait.detail}`,
      waits: true,
    };
  }
  // A machine known to lack the servers would fail the job: it is never tried. One that hasn't said goes after those
  // that have them.
  const servers = new Map(candidates.map((c) => [c.id, serversOn(services, c.id, need.provider, need.servers)]));
  const ready = candidates.filter((c) => servers.get(c.id) === "all");
  const pool = ready.some((c) => !c.wait) ? ready : candidates.filter((c) => servers.get(c.id) !== "lacks");
  if (pool.length === 0 && candidates.length > 0) {
    const names = candidates.map((c) => c.name).join(", ");
    return {
      machineId: null,
      reason: `${names} ${candidates.length === 1 ? "doesn't have" : "don't have"} the MCP servers its import tools name (${need.servers.join(", ")})`,
      waits: true,
    };
  }
  const pick = pickMachine(pool);
  return pick.machineId === null
    ? { machineId: null, reason: pick.reason, waits: true }
    : { machineId: pick.machineId, name: pick.name };
}
