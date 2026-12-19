import { createHash } from "node:crypto";
import { STAND_IN_OWNER } from "../../signInConfig.ts";
import type { RedirectSignIn } from "./types.ts";

// The sign-in service of tests and the sandbox: a page of this server (http/routes/auth.ts) with a button for the owner
// and one for somebody else. It proves nothing about who is there, so the config keeps it off any public address.

export const STAND_IN_PATH = "/auth/stand-in";

export const STAND_IN_ACCOUNTS = {
  owner: { email: STAND_IN_OWNER, emailVerified: true },
  stranger: { email: "stranger@example.com", emailVerified: true },
  unverified: { email: STAND_IN_OWNER, emailVerified: false },
} as const;
export type StandInAccount = keyof typeof STAND_IN_ACCOUNTS;

/** The code the page sends back. It carries the challenge, so the exchange checks PKCE as a real service does. */
export const standInCode = (account: StandInAccount, codeChallenge: string): string => `${account}.${codeChallenge}`;

export function createStandInProvider(): RedirectSignIn {
  return {
    kind: "redirect",
    authorizationUrl: ({ state, codeChallenge }) =>
      `${STAND_IN_PATH}?${new URLSearchParams({ state, code_challenge: codeChallenge }).toString()}`,
    exchange: ({ code, codeVerifier }) => {
      const challenge = createHash("sha256").update(codeVerifier).digest("base64url");
      const account = (Object.keys(STAND_IN_ACCOUNTS) as StandInAccount[]).find(
        (name) => code === standInCode(name, challenge),
      );
      return account ? Promise.resolve(STAND_IN_ACCOUNTS[account]) : Promise.reject(new Error("Unknown code"));
    },
  };
}
