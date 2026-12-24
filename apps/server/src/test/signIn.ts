import { SIGN_IN_PATH } from "@repo/contracts";
import { STAND_IN_PATH, type StandInAccount } from "../integrations/signIn/standIn.ts";
import { markThroughServe } from "../integrations/signIn/serveSocket.ts";
import { sessionCookieFor } from "../http/authCookies.ts";
import { asRequester } from "../services/requester.ts";
import type { createTestHarness } from "./harness.ts";

type Harness = Pick<ReturnType<typeof createTestHarness>, "app">;

/** Where a test's browser finds the server: this computer, unless `via` says what a proxy before it adds. */
interface Via {
  origin: string;
  headers: Record<string, string>;
  /** The address the proxy connects from; none over a socket. */
  peer?: string;
  /** Whether it connects to the socket `tailscale serve` is given (integrations/signIn/serveSocket.ts). */
  throughServe?: boolean;
}

/** The connection a request through `via` comes in on, as `@hono/node-server` passes it. */
function incomingFrom(via: Via) {
  const env = { incoming: { socket: { remoteAddress: via.peer } } };
  if (via.throughServe) markThroughServe(env.incoming);
  return env;
}

/** A browser on a test's cloud server: it keeps its cookies and follows nothing by itself. */
export function testBrowser({ app }: Harness, via?: Via) {
  const serverOrigin = via?.origin ?? "http://127.0.0.1:4317";
  const cookies = new Map<string, string>();
  const request = async (
    path: string,
    /** `origin`: null sends none, as a program would; unset, what a browser sends with a write. */
    { json, origin, ...init }: RequestInit & { json?: unknown; origin?: string | null } = {},
  ): Promise<Response> => {
    const headers = new Headers(init.headers);
    for (const [name, value] of Object.entries(via?.headers ?? {})) headers.set(name, value);
    // serve sends `Host: localhost` to a Unix socket, and the address asked for in X-Forwarded-Host.
    headers.set("host", via?.throughServe ? "localhost" : new URL(serverOrigin).host);
    if (cookies.size > 0) headers.set("cookie", [...cookies].map(([name, value]) => `${name}=${value}`).join("; "));
    const write = init.method !== undefined && init.method !== "GET";
    const from = origin === undefined ? (write ? serverOrigin : null) : origin;
    if (from !== null) headers.set("origin", from);
    if (json !== undefined) headers.set("content-type", "application/json");
    const res = await app.request(
      path,
      { ...init, headers, ...(json === undefined ? {} : { body: JSON.stringify(json) }) },
      via && incomingFrom(via),
    );
    for (const line of res.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(line)!;
      if (/max-age=0/i.test(line)) cookies.delete(name!);
      else cookies.set(name!, value!);
    }
    return res;
  };

  return {
    cookies,
    request,
    /** Starts signing in and picks `account` on the stand-in's page; returns where its button leads. */
    async callback(account: StandInAccount = "owner", returnTo?: string): Promise<string> {
      const query = returnTo === undefined ? "" : `?${new URLSearchParams({ returnTo }).toString()}`;
      const started = await request(`${SIGN_IN_PATH}${query}`);
      const url = new URL(started.headers.get("location")!, serverOrigin);
      if (url.pathname !== STAND_IN_PATH) throw new Error(`Sent to ${url.href}, not the stand-in`);
      const code = `${account}.${url.searchParams.get("code_challenge")}`;
      return `/auth/callback?${new URLSearchParams({ state: url.searchParams.get("state")!, code }).toString()}`;
    },
  };
}

/** A browser the owner signed in with. */
export async function signInBrowser(h: Harness) {
  const browser = testBrowser(h);
  const res = await browser.request(await browser.callback());
  if (res.status !== 302) throw new Error(`Signing in answered ${res.status}`);
  return browser;
}

/** A browser holding the credential `token`, on a server that signs in some other way than the stand-in. */
export async function browserWith(h: Harness & Pick<ReturnType<typeof createTestHarness>, "config">, token: string) {
  const browser = testBrowser(h);
  const { name, value } = await sessionCookieFor(h.config.signIn!, token, new Date(Date.now() + 60_000).toISOString());
  browser.cookies.set(name, value);
  return browser;
}

const managing = new WeakMap<object, ReturnType<typeof signInBrowser>>();

/** The first browser signed in to `h`, which can manage Cortex (ADR 0051): the same one each time it is asked for. */
export function managingBrowser(h: Harness): ReturnType<typeof signInBrowser> {
  const known = managing.get(h.app);
  if (known) return known;
  const browser = signInBrowser(h);
  managing.set(h.app, browser);
  return browser;
}

/** Runs `fn` as a request of the owner's signed-in browser would, for tests that call the services themselves. */
export const asOwner = <T>(fn: () => T): T => asRequester({ kind: "owner", id: "browser", name: "Test browser" }, fn);
