/** Who the sign-in service says is at the browser. */
export interface SignedInAccount {
  email: string;
  /** Whether the service checked that the address is theirs. Without it an address proves nothing. */
  emailVerified: boolean;
}

/**
 * The service the owner signs in with (ADR 0026): an OAuth authorization code flow with PKCE. It only says who is at the
 * browser; the credential the browser gets is this server's own (services/devices.ts).
 */
export interface SignInProvider {
  /** Where to send the browser. It comes back to `redirectUrl` with `state` and a code. */
  authorizationUrl(input: { state: string; codeChallenge: string; redirectUrl: string }): string;
  /** Trades the code for the account. Throws when the service refuses it or can't be reached. */
  exchange(input: { code: string; codeVerifier: string }): Promise<SignedInAccount>;
}
