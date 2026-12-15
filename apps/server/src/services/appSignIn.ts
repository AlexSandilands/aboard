import { APP_SIGN_IN_CODE_MS } from "@repo/contracts";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

// The codes the owner's yes makes for the desktop app (ADR 0035, docs/features/cortex.md#the-desktop-app). Each is good
// once, for a minute, and only with the secret whose hash the app sent: the code goes through the browser's address bar
// and history, the secret never leaves the app.

interface PendingCode {
  challenge: string;
  computer: string;
  expiresAt: number;
}

export interface AppSignInCodes {
  /** A new code for the app that sent `challenge`. */
  issue(input: { challenge: string; computer: string }): string;
  /**
   * The computer the app named, when `code` is one and `secret` hashes to its challenge; null otherwise. The code is
   * spent whatever the answer, so a second try with it, right or wrong, finds nothing.
   */
  redeem(code: string, secret: string): { computer: string } | null;
}

const hashOf = (secret: string) => createHash("sha256").update(secret).digest("base64url");

const same = (a: string, b: string): boolean => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
};

/** In memory: a restart drops the codes, and the app, which is waiting, says the sign-in didn't finish. */
export function createAppSignInCodes(now: () => number = Date.now): AppSignInCodes {
  const codes = new Map<string, PendingCode>();
  const sweep = () => {
    for (const [code, pending] of codes) if (pending.expiresAt <= now()) codes.delete(code);
  };
  return {
    issue({ challenge, computer }) {
      sweep();
      const code = randomBytes(24).toString("base64url");
      codes.set(code, { challenge, computer, expiresAt: now() + APP_SIGN_IN_CODE_MS });
      return code;
    },
    redeem(code, secret) {
      sweep();
      const pending = codes.get(code);
      codes.delete(code);
      if (!pending || !same(hashOf(secret), pending.challenge)) return null;
      return { computer: pending.computer };
    },
  };
}
