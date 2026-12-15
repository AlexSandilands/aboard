import { randomBytes } from "node:crypto";
import { SIGN_IN_CALLBACK_PATH, brandEnv } from "@repo/contracts";

// What a cloud server is told about signing in and the proxy before it (docs/features/cortex.md#sign-in-and-devices,
// ADR 0026). Read once, at the start, which fails rather than leave a server open or one nobody can sign in to.

export interface SignInConfig {
  /**
   * Who says who is at the browser. `local`: nobody signs in, and a caller on this computer is the owner (ADR 0041), so
   * it never runs on an exposed address. `stand-in` (tests, the sandbox) is a page that lets anyone in as the owner, so
   * it runs only on a server that nothing but this computer reaches.
   */
  provider: { kind: "workos"; apiKey: string; clientId: string } | { kind: "local" } | { kind: "stand-in" };
  /** The one account let in, by its verified address, in lower case. Empty with `local`, where nobody signs in. */
  ownerEmail: string;
  /** Where the sign-in service sends the browser back. Null with the stand-in: this server's own address. */
  redirectUrl: string | null;
  /** Signs the cookies. A new one signs every browser out. */
  cookieSecret: string;
}

/** The proxies whose headers the server knows how to check (http/proxy.ts). */
export const PROXIES = ["railway", "caddy", "tailscale"] as const;

/** The proxy whose headers are believed, or null for none: then a request that carries any is refused. */
export type TrustedProxy = (typeof PROXIES)[number] | null;

export const STAND_IN_OWNER = "owner@example.com";

/** What `brandEnv("SIGN_IN")` may name. */
const SIGN_IN_KINDS = ["local", "workos", "stand-in"] as const;

const MIN_COOKIE_SECRET = 32;
const LOOPBACK_NAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** The variables by what they hold, e.g. `brandEnv("WORKOS_API_KEY")`. */
const KEYS = {
  apiKey: "WORKOS_API_KEY",
  clientId: "WORKOS_CLIENT_ID",
  redirectUrl: "WORKOS_REDIRECT_URL",
  cookieSecret: "COOKIE_SECRET",
  ownerEmail: "OWNER_EMAIL",
} as const;

function redirectUrlOf(value: string): string {
  const name = brandEnv(KEYS.redirectUrl);
  const example = `https://<address>${SIGN_IN_CALLBACK_PATH}`;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be a whole address, like ${example}`);
  }
  if (url.pathname !== SIGN_IN_CALLBACK_PATH || url.search || url.hash || url.username || url.password) {
    throw new Error(`${name} must be the server's address followed by ${SIGN_IN_CALLBACK_PATH}, like ${example}`);
  }
  // The credential cookie is only ever sent over https, and nobody else should read it on the way.
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK_NAMES.has(url.hostname))) {
    throw new Error(`${name} must start with https:// (http:// works for this computer's own address only)`);
  }
  return url.href;
}

/**
 * The sign-in of a server in the cortex role. Throws, naming every variable that is missing, rather than run without.
 * `exposed`: it listens on a public address or behind a proxy. `network`: other computers can reach it at all.
 */
export function loadSignIn(
  env: NodeJS.ProcessEnv,
  { exposed, network = exposed }: { exposed: boolean; network?: boolean },
): SignInConfig {
  // Trimmed: a value pasted into a host's form easily brings a line break.
  const read = (key: string): string => env[brandEnv(key)]?.trim() ?? "";
  // Unset, a server nobody else can reach is this computer's own; one set up for WorkOS, or exposed, signs in with it.
  const workosSet = [KEYS.apiKey, KEYS.clientId, KEYS.redirectUrl].some((key) => read(key));
  const kind = read("SIGN_IN") || (exposed || workosSet ? "workos" : "local");
  const known = SIGN_IN_KINDS.find((name) => name === kind);
  if (!known) throw new Error(`${brandEnv("SIGN_IN")} must be ${SIGN_IN_KINDS.join(", ")}, not "${kind}"`);
  const anyCookieSecret = () => read(KEYS.cookieSecret) || randomBytes(32).toString("base64url");
  if (known === "local") {
    if (exposed) {
      throw new Error(
        `${brandEnv("SIGN_IN")}=local lets in whoever is on this computer, and behind a public address or a proxy ` +
          `everyone looks as if they were. Use ${brandEnv("SIGN_IN")}=workos there`,
      );
    }
    return { provider: { kind: known }, ownerEmail: "", redirectUrl: null, cookieSecret: anyCookieSecret() };
  }
  if (known === "stand-in") {
    if (network) {
      throw new Error(
        `${brandEnv("SIGN_IN")}=stand-in lets anyone in, so it can't be used with a public address or another ` +
          "computer's",
      );
    }
    return {
      provider: { kind: known },
      ownerEmail: STAND_IN_OWNER,
      redirectUrl: null,
      cookieSecret: anyCookieSecret(),
    };
  }
  const missing = Object.values(KEYS).filter((key) => !read(key));
  if (missing.length > 0) {
    throw new Error(
      `A cloud server needs sign-in. Set ${missing.map(brandEnv).join(", ")} (docs/features/cortex.md), ` +
        `or ${brandEnv("SIGN_IN")}=local for a server only this computer reaches`,
    );
  }
  const cookieSecret = read(KEYS.cookieSecret);
  if (cookieSecret.length < MIN_COOKIE_SECRET) {
    throw new Error(
      `${brandEnv(KEYS.cookieSecret)} must be at least ${MIN_COOKIE_SECRET} characters, such as the output of ` +
        "`openssl rand -base64 32`",
    );
  }
  const ownerEmail = read(KEYS.ownerEmail).toLowerCase();
  if (!/^[^\s@,]+@[^\s@,]+$/.test(ownerEmail))
    throw new Error(`${brandEnv(KEYS.ownerEmail)} must be one email address`);
  return {
    provider: { kind: known, apiKey: read(KEYS.apiKey), clientId: read(KEYS.clientId) },
    ownerEmail,
    redirectUrl: redirectUrlOf(read(KEYS.redirectUrl)),
    cookieSecret,
  };
}

export function loadProxy(env: NodeJS.ProcessEnv): TrustedProxy {
  const value = env[brandEnv("PROXY")]?.trim() || null;
  if (value === null) return null;
  const proxy = PROXIES.find((name) => name === value);
  if (!proxy) throw new Error(`${brandEnv("PROXY")} must be ${PROXIES.join(", ")}, not "${value}"`);
  return proxy;
}

/** The address browsers reach a cloud server at, with no trailing slash. `port`: the one it listens on now. */
export function publicOrigin(signIn: Pick<SignInConfig, "redirectUrl">, port: number): string {
  return signIn.redirectUrl ? new URL(signIn.redirectUrl).origin : `http://127.0.0.1:${port}`;
}
