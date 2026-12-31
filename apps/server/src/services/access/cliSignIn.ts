import { CLI_CODE_MS, CLI_YES_MS } from "@repo/contracts";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

// The sign-ins of command lines that aren't finished (ADR 0061, docs/features/cli.md#signing-in). Whatever goes over a
// screen, an address bar or a person's hands is worth nothing without the secret, which stays with the command line.

/** Letters and digits that are hard to take for one another. Eight of them, for ten minutes, behind the owner's sign-in. */
const LETTERS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
/** How many may wait to be typed, since anybody who reaches Cortex can ask for one. */
const MAX_WAITING = 100;

/** A code to type that waits for the owner. */
export interface TypedCode {
  code: string;
  computer: string;
  /** Where the command line that shows it called from; null when that isn't known. */
  address: string | null;
  askedAt: string;
}

interface Waiting extends TypedCode {
  challenge: string;
  /** Null until the owner has answered. */
  answer: "yes" | "no" | null;
  expiresAt: number;
}

export interface CliSignIns {
  /** The owner said yes in the browser of the same computer: a code that goes back to the command line there. */
  issue(input: { challenge: string; computer: string }): string;
  /** The computer that asked, when `code` is one of `issue`'s and `secret` is its. The code is spent whatever the answer. */
  redeem(code: string, secret: string): { computer: string } | null;
  /** A code for the owner to type on another device; null when too many wait. */
  ask(input: {
    challenge: string;
    computer: string;
    address: string | null;
  }): { code: string; expiresAt: string } | null;
  /** What waits behind a code as somebody typed it: any case, with or without the dash. */
  typed(code: string): TypedCode | null;
  /** The owner's answer. False when the code ran out, or was answered already. */
  answer(code: string, yes: boolean): boolean;
  /** How the code `secret` is behind is doing. A yes is given once. */
  outcome(secret: string): { state: "waiting" | "refused" | "expired" } | { state: "yes"; computer: string };
}

const hashOf = (secret: string) => createHash("sha256").update(secret).digest("base64url");

const same = (a: string, b: string): boolean => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
};

/** Evenly among the letters: a byte past the last whole round of them is drawn again. */
function newCode(): string {
  let code = "";
  while (code.length < 8) {
    const byte = randomBytes(1)[0]!;
    if (byte < 256 - (256 % LETTERS.length)) code += LETTERS[byte % LETTERS.length];
  }
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

const asTyped = (code: string): string => {
  const plain = code.toUpperCase().replaceAll(/[^A-Z0-9]/g, "");
  return `${plain.slice(0, 4)}-${plain.slice(4)}`;
};

/** In memory: a restart drops them, and the command line, which is waiting, says to start again. */
export function createCliSignIns(now: () => number = () => Date.now()): CliSignIns {
  const issued = new Map<string, { challenge: string; computer: string; expiresAt: number }>();
  const waiting = new Map<string, Waiting>();
  const sweep = () => {
    for (const all of [issued, waiting]) {
      for (const [code, { expiresAt }] of all) if (expiresAt <= now()) all.delete(code);
    }
  };
  return {
    issue(input) {
      sweep();
      const code = randomBytes(24).toString("base64url");
      issued.set(code, { ...input, expiresAt: now() + CLI_YES_MS });
      return code;
    },
    redeem(code, secret) {
      sweep();
      const found = issued.get(code);
      issued.delete(code);
      return found && same(hashOf(secret), found.challenge) ? { computer: found.computer } : null;
    },
    ask({ challenge, computer, address }) {
      sweep();
      // Another for the same secret takes the first one's place.
      for (const [code, w] of waiting) if (w.challenge === challenge) waiting.delete(code);
      if (waiting.size >= MAX_WAITING) return null;
      let code = newCode();
      while (waiting.has(code)) code = newCode();
      const expiresAt = now() + CLI_CODE_MS;
      const askedAt = new Date(now()).toISOString();
      waiting.set(code, { code, challenge, computer, address, askedAt, answer: null, expiresAt });
      return { code, expiresAt: new Date(expiresAt).toISOString() };
    },
    typed(code) {
      sweep();
      const found = waiting.get(asTyped(code));
      if (!found || found.answer !== null) return null;
      return { code: found.code, computer: found.computer, address: found.address, askedAt: found.askedAt };
    },
    answer(code, yes) {
      sweep();
      const found = waiting.get(asTyped(code));
      if (!found || found.answer !== null) return false;
      found.answer = yes ? "yes" : "no";
      found.expiresAt = now() + CLI_YES_MS;
      return true;
    },
    outcome(secret) {
      sweep();
      const challenge = hashOf(secret);
      const found = [...waiting.values()].find((w) => same(w.challenge, challenge));
      if (!found) return { state: "expired" };
      if (found.answer === null) return { state: "waiting" };
      waiting.delete(found.code);
      return found.answer === "yes" ? { state: "yes", computer: found.computer } : { state: "refused" };
    },
  };
}
