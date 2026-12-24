import { AUTHORIZE_PATH, CONNECT_CONFIRM_PATH, TOKEN_PATH } from "@repo/contracts";
import { createHash } from "node:crypto";
import type { StandInAccount } from "../integrations/signIn/standIn.ts";
import type { createTestHarness } from "./harness.ts";
import { managingBrowser } from "./signIn.ts";

// An assistant app connecting to a test's cloud server by signing in (ADR 0035), step by step, as the app and the
// owner's browser would.

type Harness = Pick<ReturnType<typeof createTestHarness>, "app">;

export const TEST_ORIGIN = "http://127.0.0.1:4317";
export const APP_CALLBACK = "https://app.example.com/callback";
/** A metadata document's address, which `testMetadata` knows. */
export const APP_CLIENT_ID = "https://app.example.com/client.json";
export const VERIFIER = "a-code-verifier-of-at-least-forty-three-characters-long";

export const challengeOf = (verifier: string): string => createHash("sha256").update(verifier).digest("base64url");

/** A reader that knows one app, as its document would say. */
export const testMetadata = (clientId: string) =>
  clientId === APP_CLIENT_ID
    ? Promise.resolve({ clientId, name: "Test App", redirectUris: [APP_CALLBACK] })
    : Promise.reject(new Error(`No document at ${clientId}`));

export interface AuthorizeInput {
  clientId?: string;
  redirectUri?: string;
  challenge?: string;
  resource?: string | null;
  state?: string;
}

export const authorizeQuery = ({
  clientId = APP_CLIENT_ID,
  redirectUri = APP_CALLBACK,
  challenge = challengeOf(VERIFIER),
  resource = `${TEST_ORIGIN}/mcp`,
  state = "app-state",
}: AuthorizeInput = {}): string =>
  new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    ...(resource === null ? {} : { resource }),
  }).toString();

/**
 * The owner's browser, signed in to Cortex and able to manage it, through the authorization page, the sign-in and the
 * confirm page. Returns where the browser was sent at the end, and the browser.
 */
export async function authorizeInBrowser(
  h: Harness,
  input: AuthorizeInput = {},
  { account = "owner", decision = "allow" }: { account?: StandInAccount; decision?: "allow" | "cancel" } = {},
) {
  const browser = await managingBrowser(h);
  const started = await browser.request(`${AUTHORIZE_PATH}?${authorizeQuery(input)}`);
  if (started.status !== 302) return { browser, response: started, location: null };
  const standIn = new URL(started.headers.get("location")!, TEST_ORIGIN);
  const callback = `/auth/callback?${new URLSearchParams({
    state: standIn.searchParams.get("state")!,
    code: `${account}.${standIn.searchParams.get("code_challenge")}`,
  }).toString()}`;
  const signedIn = await browser.request(callback);
  if (signedIn.status !== 302) return { browser, response: signedIn, location: null };
  const confirm = await browser.request(CONNECT_CONFIRM_PATH);
  const html = await confirm.clone().text();
  const nonce = /name="nonce" value="([^"]+)"/.exec(html)?.[1];
  if (!nonce) return { browser, response: confirm, location: null };
  const decided = await browser.request(CONNECT_CONFIRM_PATH, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ nonce, decision }).toString(),
  });
  return {
    browser,
    response: decided,
    location: decided.headers.get("location"),
    confirmHtml: html,
    confirmCsp: confirm.headers.get("content-security-policy"),
  };
}

/** A request to the token endpoint, as an app's server sends it: a form, and no Origin. */
export const tokenRequest = (h: Harness, fields: Record<string, string>) =>
  h.app.request(TOKEN_PATH, {
    method: "POST",
    headers: { host: "127.0.0.1:4317", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });

/** An app connected all the way: its access key and refresh token. */
export async function connectApp(h: Harness, input: AuthorizeInput = {}) {
  const { location } = await authorizeInBrowser(h, input);
  const code = new URL(location!).searchParams.get("code")!;
  const res = await tokenRequest(h, {
    grant_type: "authorization_code",
    code,
    redirect_uri: input.redirectUri ?? APP_CALLBACK,
    client_id: input.clientId ?? APP_CLIENT_ID,
    code_verifier: VERIFIER,
    ...(input.resource ? { resource: input.resource } : {}),
  });
  if (res.status !== 200) throw new Error(`The token endpoint answered ${res.status}: ${await res.text()}`);
  return (await res.json()) as { access_token: string; refresh_token: string; expires_in: number };
}
