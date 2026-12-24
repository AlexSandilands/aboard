import type { AppContext } from "../app.ts";
import { machineTaken } from "../sail/capacity.ts";
import type { OthersOnMachine } from "../sail/limits.ts";

// A machine's limits hold for every board of the server it works for (ADR 0038): each board judges the machine's room
// by what the others have taken of it too.

/**
 * What the boards here other than `boardId` have taken of a machine: their agents and tasks there, and how many
 * have more tasks to start there. A board the machine doesn't work for still counts what it has
 * there; it wants nothing more.
 */
export function otherBoardsOn(
  boards: ReadonlyArray<{ record: { id: string }; ctx: AppContext }>,
  boardId: string,
  machineId: string,
  at: Date,
): OthersOnMachine {
  const others: OthersOnMachine = { active: 0, waiting: 0 };
  for (const { record, ctx } of boards) {
    if (record.id === boardId) continue;
    const services = ctx.services;
    // Not this board's machine (yet): nothing of it is here.
    if (!services.fleet.list().some((m) => m.id === machineId)) continue;
    const { taken, wanting } = machineTaken(services, machineId, at);
    others.active += taken;
    if (wanting && ctx.server?.machines.worksFor(machineId, record.id) !== false) others.waiting += 1;
  }
  return others;
}
