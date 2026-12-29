import type { BoardHost } from "../boards/host.ts";
import type { Logger } from "../integrations/util.ts";
import { createServerMoveReceiver, type ServerMoveReceiver } from "./receiver.ts";
import { createServerMoveSender, type ServerMoveSender, type ServerMoveTiming } from "./sender.ts";

// A whole Cortex moving to another host (ADR 0043, docs/features/server-moves.md): the old one's side, which drives
// the move, and the new one's, which answers. A Cortex has both: the one it came by is how it moves back.

/** What only the process a Cortex runs in can do, set once it runs (server.ts `onServerMove`). */
export interface ServerMoveHooks {
  /** Starts the Cortex again on the same data dir, which switches to the copy first (staged.ts `applySwitch`). */
  relaunch(): void;
  /** A move here was cancelled: a machine's runner stops the Cortex it started only for that move. */
  ended(moveId: string): void;
  /** Stops this Cortex for good: the server is at `url` now. */
  stopHere(url: string): void;
  /**
   * Whether `stopHere` stops it once the move is done: a Cortex on the owner's computer (in its service or the desktop
   * app) does, and its runner follows the server. One on a host of its own stays up, read-only, for the week.
   */
  stopsAfterMove: boolean;
}

/**
 * A change to the devices: a revoke, a passkey added with a setup link made on this host (`setup`), or anything else.
 */
export type DevicesChange = "revoke" | "setup" | "other";

export interface ServerMoves {
  sender: ServerMoveSender;
  receiver: ServerMoveReceiver;
  setHooks(hooks: Partial<ServerMoveHooks>): void;
  /** A move away is under way, from its start: the server doesn't update meanwhile, though its boards may still run. */
  underWay(): boolean;
  /**
   * The server is moving away, from its boards going read-only to the confirm, it moved away within the week, or a move here rolled back
   * within the week: machines stay connected to it, its boards read-only, so a move, a Move back or the sweep that tells
   * them where the server is reaches them.
   */
  leaving(): boolean;
  /**
   * Why the server's devices and passkeys can't be changed here, or null when they can. Moving away, its data was copied
   * as it was, or is about to be: a change here wouldn't reach the server, and a credential revoked here would still
   * work there. The same holds through the week after, and after a rollback here. A revoke is let through while the
   * owner rolls the move back.
   */
  devicesRefusal(change?: DevicesChange): string | null;
  /** A device or passkey was revoked here: one while rolling back is kept on the move (`SenderData.revokedHere`). */
  revoked(): void;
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
    timing?: ServerMoveTiming;
  },
): ServerMoves {
  const { log, now } = deps;
  const hooks: ServerMoveHooks = {
    relaunch: () =>
      log.warn("[server-moves] the copy is in place: start this Cortex again to switch to it, as nothing here can"),
    ended: () => undefined,
    stopHere: () => undefined,
    stopsAfterMove: false,
  };
  const receiver = createServerMoveReceiver({
    host,
    relaunch: () => hooks.relaunch(),
    ended: (moveId) => hooks.ended(moveId),
    log,
    now,
    ...(deps.timing ? { timing: deps.timing } : {}),
  });
  const sender = createServerMoveSender({
    host,
    ...(deps.timing ? { timing: deps.timing } : {}),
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
    underWay: () => sender.underWay(),
    leaving: () => sender.leaving() || sender.sendingOn() || receiver.sendingBack() !== null,
    devicesRefusal(change = "other") {
      const going = sender.goingTo();
      // The owner asked for the server back here, and may be ending the roll back while the new host is gone: a revoke
      // here is the one that counts, as for a lost laptop.
      if (going?.rollingBack && change === "revoke") return null;
      if (going && !going.done) {
        return `The server is moving to ${going.address}, with its devices and passkeys as they were: change them there once it runs, or here if you roll back`;
      }
      if (going) return `The server moved to ${going.address}: change its devices and passkeys there`;
      const back = receiver.sendingBack();
      // A roll back shut out every credential that came with the copy left here: the owner gets back in to read it with
      // a setup link made here since (`shutOut` dropped the older ones, once it has rolled back), which reaches no other
      // host.
      if (back?.state === "rolled-back" && change === "setup") return null;
      if (back)
        return `The server moved back to ${(back.data as { from: string }).from}: change its devices and passkeys there`;
      return null;
    },
    revoked: () => sender.revokedHere(),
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
