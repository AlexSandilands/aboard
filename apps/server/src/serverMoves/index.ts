import type { BoardHost } from "../boards/host.ts";
import type { Logger } from "../integrations/util.ts";
import { createServerMoveReceiver, type ServerMoveReceiver } from "./receiver.ts";
import { createServerMoveSender, type ServerMoveSender } from "./sender.ts";

// A whole Cortex moving to another host (ADR 0043, docs/features/server-moves.md): the old one's side, which drives
// the move, and the new one's, which answers. A Cortex has both: the one it came by is how it moves back.

/** What only the process a Cortex runs in can do, set once it runs (server.ts `onServerMove`). */
export interface ServerMoveHooks {
  /** Starts the Cortex again on the same data dir, which switches to the copy first (staged.ts `applySwitch`). */
  relaunch(): void;
  /** Stops this Cortex for good: the server is at `url` now. */
  stopHere(url: string): void;
  /**
   * Whether `stopHere` stops it once the move is done: a Cortex on the owner's computer (in its service or the desktop
   * app) does, and its runner follows the server. One on a host of its own stays up, read-only, for the week.
   */
  stopsAfterMove: boolean;
}

export interface ServerMoves {
  sender: ServerMoveSender;
  receiver: ServerMoveReceiver;
  setHooks(hooks: Partial<ServerMoveHooks>): void;
  /**
   * The server is moving away, from the copy to the confirm, it moved away within the week, or a move here rolled back
   * within the week: machines stay connected to it, its boards read-only, so a move, a Move back or the sweep that tells
   * them where the server is reaches them.
   */
  leaving(): boolean;
  start(): void;
  close(): void;
}

/** How often a Cortex sweeps moves: ones that ran out of time, and machines to tell where the server went. */
const SWEEP_MS = 60_000;

export function createServerMoves(
  host: BoardHost,
  deps: {
    log: Logger;
    now: () => Date;
    fetch?: typeof fetch;
    /** The instance id of this Cortex's own runner (ADR 0041), when it has one. */
    ownRunner: () => string | null;
  },
): ServerMoves {
  const { log, now } = deps;
  const hooks: ServerMoveHooks = {
    relaunch: () =>
      log.warn("[server-moves] the copy is in place: start this Cortex again to switch to it, as nothing here can"),
    stopHere: () => undefined,
    stopsAfterMove: false,
  };
  const receiver = createServerMoveReceiver({ host, relaunch: () => hooks.relaunch(), log, now });
  const sender = createServerMoveSender({
    host,
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ownMachine: () => {
      const instanceId = deps.ownRunner();
      const machine = instanceId
        ? host.store.machines.all().find((m) => m.instanceId === instanceId && m.replacedAt === null)
        : undefined;
      return machine ? { id: machine.id, name: machine.name } : null;
    },
    get stopsAfterMove() {
      return hooks.stopsAfterMove;
    },
    stopHere: (url) => hooks.stopHere(url),
    oldDeleted: (moveId) => receiver.oldDeleted(moveId),
    log,
    now,
  });
  let timer: NodeJS.Timeout | undefined;
  const sweep = () => {
    receiver.sweep();
    void receiver.sendBack().catch((error: unknown) => log.warn(`[server-moves] ${String(error)}`));
    void sender.sweep().catch((error: unknown) => log.warn(`[server-moves] ${String(error)}`));
  };
  return {
    sender,
    receiver,
    setHooks: (next) => void Object.assign(hooks, next),
    leaving: () => sender.leaving() || sender.sendingOn() || receiver.sendingBack() !== null,
    start() {
      receiver.resume();
      sender.resume();
      sweep();
      timer = setInterval(sweep, SWEEP_MS).unref();
    },
    close() {
      clearInterval(timer);
      sender.close();
      receiver.close();
    },
  };
}
