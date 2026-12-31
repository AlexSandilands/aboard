import { randomBytes, randomUUID } from "node:crypto";
import type { Passkey } from "@repo/contracts";
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { AppError, notFound } from "../../errors.ts";
import type { PasskeyRecord } from "../../db/repos/passkeys.ts";
import type { Core } from "../core.ts";
import { sha256 } from "./credentials.ts";

// The owner's passkeys, on a Cortex that signs in with them (docs/features/cortex.md#passkeys, ADR 0041). The server
// keeps each one's public key; the browser and the authenticator do the rest. No outside service is asked anything.

/** Loaded at the first sign-in or setup: it and its certificate parsers take several megabytes, and a runner never needs it. */
const webauthn = () => import("@simplewebauthn/server");

const conflict = (message: string) => new AppError("CONFLICT", message);
const validation = (message: string) => new AppError("VALIDATION", message);

/** How long a setup link works: long enough to open it on another device, short enough not to be found later. */
export const SETUP_CODE_MS = 30 * 60 * 1000;
/** How long a sign-in's challenge could be answered: the signing-in cookie that carries it lasts ten minutes. */
const CHALLENGE_MS = 10 * 60 * 1000;

/** What a ceremony checks the browser's answer against: this server's address, and the challenge it gave. */
export interface Ceremony {
  /** The address the browser is at, `https://board.example.com`. */
  origin: string;
  /** The challenge given to the browser, base64url. */
  challenge: string;
}

export interface PasskeysService {
  list(): Passkey[];
  count(): number;
  /** What the browser is asked to make a passkey with. `userName` is what the passkey is listed as on the device. */
  registrationOptions(input: Ceremony & { userName: string }): Promise<PublicKeyCredentialCreationOptionsJSON>;
  /**
   * Checks a new passkey against `ceremony` and keeps it. Throws VALIDATION for one that doesn't verify. With
   * `setupCode`, it is kept only if that code is live, and the code is used up with it: a passkey that doesn't verify
   * leaves the link working.
   */
  register(
    response: RegistrationResponseJSON,
    ceremony: Ceremony,
    name: string,
    options?: { setupCode?: string },
  ): Promise<Passkey>;
  /** What the browser is asked to sign in with: any of the owner's passkeys. */
  authenticationOptions(input: Ceremony): Promise<PublicKeyCredentialRequestOptionsJSON>;
  /** The passkey the browser signed with, checked against `ceremony`. Throws VALIDATION for one that doesn't verify. */
  authenticate(response: AuthenticationResponseJSON, ceremony: Ceremony): Promise<Passkey>;
  rename(id: string, name: string): Passkey;
  /** Why no passkey can be revoked now; null when one can. */
  revokeRefusal(): string | null;
  /** Throws CONFLICT for the last one: the owner couldn't sign in again without a setup link. */
  revoke(id: string): void;
  /** A new one-time setup code, in place of any there was. Returned this once; only its hash is kept. */
  issueSetupCode(): string;
  /** Whether `code` is the live setup code. It stays live: `register` uses it up. */
  setupCodeLive(code: string): boolean;
  /** Whether `code` ran out unused, and no code has taken its place. */
  setupCodeLapsed(code: string): boolean;
}

/** Field by field, so a column added later isn't sent to the browser by itself. */
const passkeyOf = ({ id, name, createdAt, lastUsedAt }: PasskeyRecord): Passkey => ({
  id,
  name,
  createdAt,
  lastUsedAt,
});

/** The relying party's id: the address's host name, which a passkey is bound to. */
const rpIdOf = (origin: string): string => new URL(origin).hostname;

const challengeBytes = (challenge: string) => new Uint8Array(Buffer.from(challenge, "base64url"));

/**
 * The authenticator transports the WebAuthn spec names; anything else a browser sends is dropped. Wider than the
 * library's `AuthenticatorTransport`, which is the DOM's older list.
 */
const TRANSPORTS = new Set<string>(["ble", "cable", "hybrid", "internal", "nfc", "smart-card", "usb"]);

/**
 * Challenges answered, until they could no longer be: a signing-in cookie lasts ten minutes. One for the whole server,
 * not one per board: every board's app (and the one that answers a board id nobody has) checks against the same
 * passkeys, so a list of its own would let the same answer in once through each.
 */
const spent = new Map<string, number>();

export function createPasskeysService(
  core: Pick<Core, "server" | "now">,
  { rpName }: { rpName: string },
): PasskeysService {
  const { passkeys: repo, write } = core.server;
  const now = () => core.now().toISOString();

  const find = (id: string): PasskeyRecord => {
    const record = repo.get(id);
    if (!record) throw notFound("passkey", id);
    return record;
  };
  const revokeRefusal = (): string | null =>
    repo.count() <= 1
      ? "This is the last passkey: add another first, or nobody could sign in without a setup link"
      : null;

  return {
    list: () => repo.list().map(passkeyOf),
    count: () => repo.count(),

    registrationOptions: async ({ origin, challenge, userName }) =>
      (await webauthn()).generateRegistrationOptions({
        rpName,
        rpID: rpIdOf(origin),
        userName,
        challenge: challengeBytes(challenge),
        // Not the same twice on one authenticator: it would take the place of the one it has.
        excludeCredentials: repo.list().map((p) => ({ id: p.credentialId, transports: p.transports })),
        // A passkey the browser can offer without being told which (discoverable), and that asks who is there.
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
        attestationType: "none",
        // ES256, EdDSA and RS256. Left to itself the library offers ML-DSA first, which Proton Pass makes but can't use.
        supportedAlgorithmIDs: [-7, -8, -257],
      }),

    async register(response, { origin, challenge }, name, { setupCode } = {}) {
      const { verifyRegistrationResponse } = await webauthn();
      let verified;
      try {
        verified = await verifyRegistrationResponse({
          response,
          expectedChallenge: challenge,
          expectedOrigin: origin,
          expectedRPID: rpIdOf(origin),
          requireUserVerification: true,
        });
      } catch (error) {
        throw validation(`The new passkey didn't verify: ${error instanceof Error ? error.message : "unreadable"}`);
      }
      if (!verified.verified) throw validation("The new passkey didn't verify");
      const { credential } = verified.registrationInfo;
      const at = now();
      const record: PasskeyRecord = {
        id: randomUUID(),
        credentialId: credential.id,
        publicKey: Buffer.from(credential.publicKey).toString("base64url"),
        counter: credential.counter,
        transports: (credential.transports ?? []).filter((t: string) => TRANSPORTS.has(t)),
        name,
        createdAt: at,
        // A setup link signs the browser in with the passkey it adds, so that counts as its first use.
        lastUsedAt: setupCode === undefined ? null : at,
      };
      write(() => {
        if (setupCode !== undefined && !repo.takeSetupCode(sha256(setupCode), now())) {
          throw validation("This setup link is used or expired");
        }
        if (repo.byCredential(record.credentialId)) throw conflict("This passkey is added already");
        repo.insert(record);
      });
      return passkeyOf(record);
    },

    authenticationOptions: async ({ origin, challenge }) =>
      (await webauthn()).generateAuthenticationOptions({
        rpID: rpIdOf(origin),
        challenge: challengeBytes(challenge),
        // Empty: the browser offers whichever of the owner's passkeys it has, with nothing about them in the page.
        allowCredentials: [],
        userVerification: "required",
      }),

    async authenticate(response, { origin, challenge }) {
      // Each challenge is answered once: a copied signing-in cookie and answer can't sign in again while the cookie
      // lasts, even with a passkey that keeps no counter.
      const at = core.now().getTime();
      for (const [spentOne, until] of spent) if (until < at) spent.delete(spentOne);
      if (spent.has(challenge)) throw validation("This sign-in was used already: start again");
      spent.set(challenge, at + CHALLENGE_MS);
      const record = repo.byCredential(response.id);
      if (!record) throw validation("That passkey isn't one of this server's");
      const { verifyAuthenticationResponse } = await webauthn();
      let verified;
      try {
        verified = await verifyAuthenticationResponse({
          response,
          expectedChallenge: challenge,
          expectedOrigin: origin,
          expectedRPID: rpIdOf(origin),
          credential: {
            id: record.credentialId,
            publicKey: new Uint8Array(Buffer.from(record.publicKey, "base64url")),
            counter: record.counter,
            transports: record.transports,
          },
          requireUserVerification: true,
        });
      } catch (error) {
        // Among them: a counter that went back, which is what a copied authenticator looks like.
        throw validation(`The passkey didn't verify: ${error instanceof Error ? error.message : "unreadable"}`);
      }
      if (!verified.verified) throw validation("The passkey didn't verify");
      const usedAt = now();
      write(() => repo.used(record.id, verified.authenticationInfo.newCounter, usedAt));
      return passkeyOf({ ...record, lastUsedAt: usedAt });
    },

    rename(id, name) {
      find(id);
      write(() => repo.rename(id, name));
      return passkeyOf(find(id));
    },

    revokeRefusal,

    revoke(id) {
      find(id);
      write(() => {
        const refused = revokeRefusal();
        if (refused) throw conflict(refused);
        repo.remove(id);
      });
    },

    issueSetupCode() {
      const code = randomBytes(32).toString("base64url");
      const expiresAt = new Date(core.now().getTime() + SETUP_CODE_MS).toISOString();
      write(() => repo.replaceSetupCode(sha256(code), expiresAt));
      return code;
    },

    setupCodeLive: (code) => repo.setupCodeLive(sha256(code), now()),
    setupCodeLapsed: (code) => repo.setupCodeLapsed(sha256(code), now()),
  };
}
