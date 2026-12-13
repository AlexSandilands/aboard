import { randomInt } from "node:crypto";
import type { PairMachineInput, PairedBoard } from "@repo/contracts";
import { AppError } from "../errors.ts";
import type { Core } from "./core.ts";
import { TOUCH_INTERVAL_MS, newCredential, recordFor, sha256 } from "./credentials.ts";
import { createFailureLimit } from "./failureLimit.ts";

// A runner's side of pairing (docs/features/fleet.md#pairing, ADR 0015): one-time codes made on the
// runner itself, exchanged once for a token the board keeps. Only hashes are stored.

/** How long a pairing code works. Long enough to type it into the board, short enough that a leaked one is stale. */
export const PAIRING_CODE_TTL_MS = 10 * 60 * 1000;

// No 0/O or 1/I/L, so a code read aloud or retyped can't be got wrong. 12 of 31 symbols is 59 bits.
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const CODE_LENGTH = 12;

/** A code as typed: any case, with or without the dashes. */
const normalizeCode = (code: string): string => code.toUpperCase().replace(/[^0-9A-Z]/g, "");

function newCode(): string {
  let code = "";
  for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return code;
}

/** A board paired with this runner, as `pair list` shows it. Never carries the token. */
export interface MachinePairing {
  tokenId: string;
  board: PairedBoard;
  pairedAt: string;
  lastUsedAt: string | null;
}

export interface FleetAuthService {
  /**
   * A new one-time pairing code, shown once: `XXXX-XXXX-XXXX`, good for `PAIRING_CODE_TTL_MS`. It replaces any code
   * still outstanding, so only the newest one printed works.
   */
  createPairingCode(): { code: string; expiresAt: string };
  /**
   * Exchanges a pairing code for a token, returned this once. A board pairing again replaces its earlier token.
   * Throws VALIDATION for a code that is wrong, used or expired (or after too many wrong ones from `peer`, the
   * address asking), and CONFLICT when another board is paired: a runner serves one board, and the code stays
   * usable by the board that is.
   */
  pair(input: PairMachineInput, peer?: string | null): { token: string; tokenId: string };
  /** The pairing a token belongs to, or null for one that is malformed, unknown or revoked. */
  verify(token: string): MachinePairing | null;
  pairings(): MachinePairing[];
  /** Whether any board is paired. */
  paired(): boolean;
  /** Revokes one token by id; false when there is none. */
  revoke(tokenId: string): boolean;
  /** Revokes every token and outstanding code; returns how many tokens went. */
  revokeAll(): number;
}

export function createFleetAuthService(core: Pick<Core, "repos" | "now" | "write">): FleetAuthService {
  const repo = core.repos.fleetAuth;
  const wrongCodes = createFailureLimit(() => core.now());

  const pairingOf = (t: {
    id: string;
    boardInstanceId: string;
    boardName: string;
    createdAt: string;
    lastUsedAt: string | null;
  }): MachinePairing => ({
    tokenId: t.id,
    board: { instanceId: t.boardInstanceId, name: t.boardName },
    pairedAt: t.createdAt,
    lastUsedAt: t.lastUsedAt,
  });

  return {
    createPairingCode() {
      const now = core.now();
      const code = newCode();
      const expiresAt = new Date(now.getTime() + PAIRING_CODE_TTL_MS).toISOString();
      core.write(() => {
        repo.deleteCodes();
        repo.addCode(sha256(code), now.toISOString(), expiresAt);
      });
      return { code: code.replace(/(.{4})(?=.)/g, "$1-"), expiresAt };
    },

    pair({ code, board }, peer) {
      const now = core.now();
      if (wrongCodes.exceeded(peer)) {
        throw new AppError("VALIDATION", "Too many wrong pairing codes. Wait a minute and try again.");
      }
      return core.write(() => {
        if (!repo.takeCode(sha256(normalizeCode(code)), now.toISOString())) {
          wrongCodes.failed(peer);
          throw new AppError("VALIDATION", "That pairing code is wrong, already used or expired.");
        }
        const other = repo.tokens().find((t) => t.boardInstanceId !== board.instanceId);
        if (other) {
          // Thrown inside the write, so the code is not spent on a board that can't have it.
          throw new AppError(
            "CONFLICT",
            `This machine is already paired with another board (${other.boardName}). Unpair it on this machine first.`,
          );
        }
        repo.deleteTokensOfBoard(board.instanceId);
        const { id, token, secretHash } = newCredential();
        repo.addToken({
          id,
          secretHash,
          boardInstanceId: board.instanceId,
          boardName: board.name,
          createdAt: now.toISOString(),
          lastUsedAt: null,
        });
        return { token, tokenId: id };
      });
    },

    verify(token) {
      const record = recordFor(token, (id) => repo.token(id));
      if (!record) return null;
      const now = core.now();
      if (!record.lastUsedAt || now.getTime() - Date.parse(record.lastUsedAt) > TOUCH_INTERVAL_MS) {
        record.lastUsedAt = now.toISOString();
        core.write(() => repo.touchToken(record.id, now.toISOString()));
      }
      return pairingOf(record);
    },

    pairings: () => repo.tokens().map(pairingOf),
    paired: () => repo.tokens().length > 0,
    revoke: (tokenId) => core.write(() => repo.deleteToken(tokenId) > 0),
    revokeAll: () =>
      core.write(() => {
        repo.deleteCodes();
        return repo.deleteTokens();
      }),
  };
}
