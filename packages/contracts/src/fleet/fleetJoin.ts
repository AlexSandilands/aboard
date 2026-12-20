import { z } from "zod";
import { DeviceName } from "../access/devices.ts";
import { PairedBoard } from "./fleet.ts";

// How a machine joins a board with a short code (docs/features/fleet.md#joining-with-a-code, ADR 0031): the owner makes
// the code on the board, and the machine swaps it for a credential of its own.

/** `POST`: a new code, which cancels the last. `GET` and `DELETE` on `/:id`: how it goes, and cancelling it. The owner's. */
export const JOIN_CODES_PATH = "/api/fleet/join-codes";

/**
 * On a board and a cloud server, open to a machine that has no credential yet. `GET` answers `JoinInfo`, with which the
 * machine checks the address before it sends the code there; `POST` swaps the code for a credential.
 */
export const FLEET_JOIN_PATH = "/fleet/join";

/** `POST /api/fleet/join-codes`: the one response with the code in it, as it is shown: `XXXX-XXXX`. */
export const NewJoinCode = z.object({ id: z.string(), code: z.string(), expiresAt: z.string() });
export type NewJoinCode = z.infer<typeof NewJoinCode>;

/**
 * - `waiting`: nobody has used it.
 * - `taken`: a machine swapped it, and hasn't connected yet.
 * - `joined`: that machine has connected.
 * - `expired`, `cancelled`: it was never used, and can't be now.
 */
export const JoinCodeState = z.enum(["waiting", "taken", "joined", "expired", "cancelled"]);
export type JoinCodeState = z.infer<typeof JoinCodeState>;

/** `GET /api/fleet/join-codes/:id`. Gone once the board restarts, with the code itself. */
export const JoinCodeStatus = z.object({
  id: z.string(),
  state: JoinCodeState,
  expiresAt: z.string(),
  /** Who used it, under the name the board has for it; null while nobody has. */
  machine: z
    .object({
      name: z.string(),
      /** The machine's id on the board; null until it has connected. */
      id: z.string().nullable(),
      /** The board knew this install already: it got its old place back. */
      again: z.boolean(),
    })
    .nullable(),
});
export type JoinCodeStatus = z.infer<typeof JoinCodeStatus>;

/** `GET /fleet/join`: all a board says of itself to somebody without a credential. */
export const JoinInfo = z.object({
  /** The product id, so a machine can tell our server from whatever else answers on the address. */
  id: z.string(),
  instanceId: z.uuid(),
  protocolVersion: z.number().int().positive(),
});
export type JoinInfo = z.infer<typeof JoinInfo>;

/** `POST /fleet/join`. */
export const JoinInput = z.object({
  code: z.string().trim().min(1).max(40),
  /** Which install asks, which the credential is then tied to, and what it calls itself. */
  machine: z.object({ instanceId: z.uuid(), name: DeviceName }),
  /**
   * The credential this install connects to the board with now, when it joins again: the proof that it is the machine
   * the board knows, since anyone can send an instance id.
   */
  credential: z.string().min(1).max(200).optional(),
});
export type JoinInput = z.infer<typeof JoinInput>;

/** The one response that carries the credential: the board keeps only its hash. */
export const JoinResult = z.object({
  token: z.string(),
  board: PairedBoard,
  /** What the board calls the machine. */
  name: z.string(),
});
export type JoinResult = z.infer<typeof JoinResult>;
