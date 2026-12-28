import { mcpServersIn, pickMachine, type AgentHarness, type PickCandidate } from "@repo/contracts";
import type { Services } from "../../services/types.ts";
import { operationCandidates, type OperationFleet } from "./operationMachine.ts";
import { userMcpOn } from "./userMcp.ts";

// Which machine runs an import's agent, and which provider there (docs/features/issue-import.md#on-a-machine): the
// machine its ticket system names, waited for while it can't take it, or any that can, as for any task-less operation
// (operationMachine.ts). The two are picked together, as each machine's CLIs have their own MCP servers: a provider
// that has the ones the import tools name, as its machine last said (its `userMcp` report), goes before one that hasn't
// said, and one that said it lacks them is never tried. The provider must be signed in there.

export interface ImportMachineNeed {
  /** The machine named for it (a ticket system's Import machine); null for any. */
  machineId: string | null;
  /** The providers that may run it, the first one first. One, when the ticket system picked it. */
  providers: readonly AgentHarness[];
  /** The MCP servers its tools name, by the keys tool rules use. */
  servers: readonly string[];
  /**
   * On Any: the machine it was sent to before the board restarted, which may still be running it. It goes there again
   * whenever that machine can take it, so the job there is joined; `waitFor` holds it for that machine meanwhile.
   */
  previous?: { machineId: string; waitFor: boolean };
}

export type ImportMachinePick =
  | { machineId: string; name: string; provider: AgentHarness }
  /** `waits` while one may take it later; not when the machine named for it is gone. */
  | { machineId: null; reason: string; waits: boolean };

/** One provider on one machine. */
interface Option {
  provider: AgentHarness;
  machine: PickCandidate;
  /** What its CLI there has of the servers (mcpServersIn). */
  has: ReturnType<typeof mcpServersIn>;
}

export function pickImportMachine(
  services: Services,
  fleet: OperationFleet,
  need: ImportMachineNeed,
  now = new Date(),
): ImportMachinePick {
  // The machine named for it, or the one it was sent to before, takes it whatever its Takes new work says of others.
  const prefer = need.machineId ?? need.previous?.machineId ?? null;
  // Every provider on every machine, in the providers' order. One must be signed in there itself: another working is no
  // help.
  const options = need.providers.flatMap((provider): Option[] =>
    operationCandidates(services, fleet, { capability: "imports", agent: true, provider, prefer }, now).map(
      (machine) => ({
        provider,
        machine,
        has: mcpServersIn(userMcpOn(services, machine.id, provider), need.servers),
      }),
    ),
  );
  const on = (machineId: string) => options.filter((o) => o.machine.id === machineId);
  const picked = ({ machine, provider }: Option): ImportMachinePick => ({
    machineId: machine.id,
    name: machine.name,
    provider,
  });
  const RANK = { all: 0, unknown: 1, lacks: 2 } as const;
  /** The best of a machine's providers that can start now; one that lacks the servers refuses there, naming them. */
  const readyOn = (machineId: string) =>
    on(machineId)
      .filter((o) => !o.machine.wait)
      .toSorted((a, b) => RANK[a.has] - RANK[b.has])[0];
  /** Why none of them can start now: the one that has the servers says it, else the first. */
  const waitOn = (machineId: string) =>
    on(machineId).toSorted((a, b) => RANK[a.has] - RANK[b.has])[0]?.machine.wait?.detail ?? "it can't run an agent";

  if (need.machineId) {
    if (on(need.machineId).length === 0) {
      return {
        machineId: null,
        reason: "the machine chosen to import its tickets isn't one of your machines any more",
        waits: false,
      };
    }
    const ready = readyOn(need.machineId);
    // A provider there that has the servers but can't start now is worth waiting for, rather than a refusal.
    const later = on(need.machineId).some((o) => o.has === "all");
    if (ready && (ready.has !== "lacks" || !later)) return picked(ready);
    return { machineId: null, reason: waitOn(need.machineId), waits: true };
  }
  const before = need.previous && on(need.previous.machineId)[0]?.machine;
  const again = before && readyOn(before.id);
  if (again) return picked(again);
  if (before && need.previous!.waitFor) {
    return {
      machineId: null,
      reason: `it was sent to ${before.name} before the board restarted and may still be running there, but ${waitOn(before.id)}`,
      waits: true,
    };
  }
  // A machine whose providers are known to lack the servers would fail the job: it is never tried. One that hasn't said
  // goes after those that have them.
  for (const has of ["all", "unknown"] as const) {
    for (const provider of need.providers) {
      const pool = options.filter((o) => o.provider === provider && o.has === has && !o.machine.wait);
      const pick = pickMachine(pool.map((o) => o.machine));
      if (pick.machineId !== null) return { machineId: pick.machineId, name: pick.name, provider };
    }
  }
  const able = options.filter((o) => o.has !== "lacks");
  if (able.length === 0 && options.length > 0) {
    const names = [...new Set(options.map((o) => o.machine.name))];
    return {
      machineId: null,
      reason: `${names.join(", ")} ${names.length === 1 ? "doesn't have" : "don't have"} the MCP servers its import tools name (${need.servers.join(", ")})`,
      waits: true,
    };
  }
  const first = able.filter((o) => o.provider === able[0]?.provider).map((o) => o.machine);
  const pick = pickMachine(first);
  return { machineId: null, reason: pick.machineId === null ? pick.reason : "no machine can take it", waits: true };
}
