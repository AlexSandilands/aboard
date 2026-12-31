import type { MachineTrust } from "@repo/contracts";
import type { AppContext } from "../../app.ts";

/** What a machine's credential allows is shown on every board of the server, an archived one too. */
export function tellBoards(ctx: AppContext): void {
  const boards = ctx.server?.boards.readable().map((board) => board.ctx) ?? [ctx];
  for (const { bus } of boards) bus.publish({ type: "fleet.changed" });
}

/**
 * How far the owner trusts a machine's agents (ADR 0046), set by them on its page or with `machines trust`. A lower level
 * takes back, on every board, the approvals the higher one gave. Returns the level it had.
 */
export function setMachineTrust(ctx: AppContext, id: string, trust: MachineTrust): MachineTrust {
  const { services, server } = ctx;
  const { before } = services.machineTrust.set(id, trust);
  // Whatever the level was: a sweep a board failed last time is done again now, as setting the same level again is how
  // the owner retries (M40). Each board is swept on its own, and an archived one when it is restored.
  if (server) server.boards.trustLowered();
  else services.approvals.recheckTrust();
  if (before !== trust) {
    console.info(`[fleet] ${services.fleet.get(id).name} is trusted ${trust} (was ${before})`);
    tellBoards(ctx);
  }
  return before;
}
