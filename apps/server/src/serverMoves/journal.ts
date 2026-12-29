import type {
  BoardMoveRefusal,
  Requester,
  ServerMoveManifest,
  ServerMoveRunnerView,
  ServerMoveSignIn,
  ServerMoveStage,
  ServerMoveTarget,
} from "@repo/contracts";
import type { ServerMoveRecord } from "../db/repos/serverMoves.ts";
import type { CopiedCredentials } from "./staged.ts";

// What each side of a server move keeps of it in the server's journal, beside the columns (docs/features/server-moves.md):
// one place reads each side's rows, so a change to either format has one place to give older rows their defaults.

/** What the old Cortex keeps of a move beside the columns. */
export interface SenderData {
  stage: ServerMoveStage;
  targetKind: ServerMoveTarget["kind"];
  /** Where it goes, in words. */
  to: string;
  machineId?: string | null;
  /** Moving to a machine: how its Cortex signs in, without a provider's secrets, which stay in memory (`providerSecrets`). */
  signIn?: ServerMoveSignIn | null;
  /** The new Cortex's address. */
  address: string | null;
  /** Moving to an installed Cortex: the owner's yes in the browser. */
  secret?: string;
  state?: string;
  key?: string;
  /** The move's id on the new Cortex (the same as here, but for an installed one). */
  remoteId?: string;
  /** Moving back: the move that brought the server here. */
  backFrom?: string | null;
  /**
   * After the switch the new Cortex is reached only through its machine's runner: a Move back to a machine's Cortex
   * at no https address of its own. That runner then stays here until Finish, as the way to it. Unset on moves
   * started before it was recorded, which went by the sign-in (`local`).
   */
  viaRunner?: boolean;
  error: string | null;
  /**
   * A device or passkey was revoked here while rolling back: only this host has the revoke, so the move doesn't go on
   * at the new one, and the roll back carries on until it lets it.
   */
  revokedHere?: boolean;
  refusals: BoardMoveRefusal[];
  /** The boards this move archived, which it turns back on if it doesn't go ahead. */
  archived?: string[];
  /** Every board here is archived for the move. Unset on moves from before the images went first: see `isLocked`. */
  locked?: boolean;
  /** Since when it is on hold, waiting for the work here to end. */
  heldAt?: string;
  manifest?: ServerMoveManifest;
  /** Commit was asked for: the new Cortex may run on the copy from then on. */
  commitSent?: boolean;
  switchedAt?: string;
  /** Confirm was asked for: the new Cortex may run its boards from then on, so this one never turns its own back on. */
  confirmSent?: boolean;
  confirmed?: boolean;
  setupLink?: string | null;
  runners: ServerMoveRunnerView[];
  ownerSignedIn: boolean;
  connectCommand?: string | null;
  keptUntil?: string | null;
  /** Why the move is to be ended, once the new Cortex can be told. */
  aborting?: string;
  /**
   * How it is being ended, kept from before the first board runs again: the boards change from then on, so a start
   * again carries on ending it and never sends the copy made before. `locked`: whether they were all read-only for it.
   */
  ending?: { why: string; stage: "failed" | "cancelled"; locked: boolean };
  dismissed?: boolean;
}

/** What the new Cortex keeps of a move beside the columns. */
export interface ReceiverData {
  /** The old Cortex's address. */
  from: string;
  by: Requester | null;
  copyUntil: string;
  finishBy: string;
  manifest?: ServerMoveManifest;
  why?: string;
  /** Moving to passkey sign-in: the link that adds the owner's passkey here, for 30 minutes. */
  setupLink?: string | null;
  switchedAt?: string;
  arrivedAt?: string;
  confirmedAt?: string;
  /** The machine the old copy stays on, when the old Cortex ran on one of the server's machines. */
  fromMachine?: { id: string; name: string } | null;
  /** The old Cortex stops once it let go (this computer's, in a service or the app): Move back goes to its machine. */
  fromStops?: boolean;
  /** Moving back: the move the copy here left by. */
  backFrom?: string | null;
  /** The old copy was deleted, after the week. */
  oldDeleted?: boolean;
  /** When the owner rolled back: for a week after, a machine that turns up here is sent back to `from`. */
  rolledBackAt?: string;
  /** The credentials that came with the copy, which a roll back shuts out of it. */
  copied?: CopiedCredentials;
}

/** The old Cortex's record of a move it sent. */
export const senderDataOf = (move: ServerMoveRecord): SenderData => move.data as unknown as SenderData;

/** Whether the boards here are archived for the move: nothing changes here any more that the copy would miss. */
export const isLocked = (data: SenderData): boolean => data.locked ?? Boolean(data.archived?.length || data.commitSent);

/** The new Cortex's record of a move it took in. */
export const receiverDataOf = (move: ServerMoveRecord): ReceiverData => move.data as unknown as ReceiverData;
