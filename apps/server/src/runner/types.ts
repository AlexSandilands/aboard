import type { CortexLink } from "../integrations/fleet/cortexLink.ts";
import type { LocalBoard } from "../integrations/types.ts";
import type { SelfUpdater } from "../integrations/fleet/selfUpdate.ts";
import type { Services } from "../services/types.ts";

// What a store on a runner knows of the others (ADR 0038): the runner works for every board of one server, with a store
// for each. A store needs none of it to do its board's work; what is the machine's, or counted across the boards, goes
// through `RunnerScope`, which a board and a test of one store have none of.

/** One store's view of the runner it is in. */
export interface RunnerScope {
  /** The server's id for the board this store is for; null for the first store, the board the runner knows the server by. */
  boardId: string | null;
  /** Work going on in every store: an update or a restart of the runner waits for all of it. */
  workInFlight(): number;
  /** What the first store does for the whole machine; null in the first store itself. */
  machine: { updater: SelfUpdater; localBoard: () => LocalBoard | null } | null;
  /** Every store that is open, this one too, for what is counted across them. */
  stores(): Array<{ boardId: string | null; services: Services }>;
  /**
   * Removes the store of a board the server deleted, with its folder; nothing for one there is none of, or the first.
   * The reason it can't while it still holds a task of that board or works for it.
   */
  dropStore(boardId: string): string | null;
  /**
   * How this store asks the Cortex it works for, whose tasks it keeps no copies of (ADR 0042); null when the runner
   * connects to no Cortex (a board on a computer pairs with it, or it connects to one), which keeps copies as before.
   */
  cortex(): CortexLink | null;
}
