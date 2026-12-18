import type { Context } from "hono";

/** Who the sign-in service says is at the browser. */
export interface SignedInAccount {
  /** An email address, or with Tailscale the tailnet login, which may be one like `alex@github`. */
  email: string;
  /** Whether the service checked that the address is theirs. Without it an address proves nothing. */
  emailVerified: boolean;
}

/**
 * Who is at the browser, as the server is told it: an account the owner check compares with `OWNER_EMAIL`, or one of
 * the owner's own passkeys, which only the owner has.
 */
export type SignedIn = SignedInAccount | { passkey: string };

/**
 * An OAuth authorization code flow with PKCE (WorkOS, OpenID Connect, the stand-in): the browser goes to the service
 * and comes back to the callback with a code.
 */
export interface RedirectSignIn {
  kind: "redirect";
  /** Where to send the browser. It comes back to `redirectUrl` with `state` and a code. */
  authorizationUrl(input: {
    state: string;
    codeChallenge: string;
    /** For OpenID Connect, which puts it in the ID token so one can't be replayed into another sign-in. */
    nonce: string;
    redirectUrl: string;
  }): string | Promise<string>;
  /** Trades the code for the account. Throws when the service refuses it or can't be reached. */
  exchange(input: {
    code: string;
    codeVerifier: string;
    nonce: string;
    redirectUrl: string;
    /** When this sign-in began (ms), so OpenID Connect can tell a sign-in made for it from an earlier one. */
    startedAt: number;
  }): Promise<SignedInAccount>;
}

/**
 * A proxy before the server says who is at the browser in a header (Tailscale): there is nobody to send the browser to.
 * The guard has checked the proxy's other headers by then.
 */
export interface HeaderSignIn {
  kind: "header";
  /** Who the proxy says made this request, or null when it says nobody (a tagged node, Funnel). */
  identify(c: Context): Promise<SignedInAccount | null>;
}

/** The server's own pages ask the browser for the owner's passkey (http/routes/passkeys.ts). */
export interface CeremonySignIn {
  kind: "ceremony";
}

/** Nobody signs in (`local`, ADR 0041): the guard lets a caller on this computer in as the owner. */
export interface NoSignIn {
  kind: "none";
}

/**
 * The way the owner signs in (ADR 0026, ADR 0041). It only says who is at the browser; the credential the browser gets
 * is this server's own (services/devices.ts), whichever it is.
 */
export type SignInProvider = RedirectSignIn | HeaderSignIn | CeremonySignIn | NoSignIn;
