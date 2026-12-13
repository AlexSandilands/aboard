import { randomBytes } from "node:crypto";
import { SIGN_IN_CALLBACK_PATH, brandEnv } from "@repo/contracts";

// What a cloud server is told about signing in and the proxy before it (docs/features/cortex.md#sign-in-and-devices,
// ADR 0026). Read once, at the start, which fails rather than leave a server open or one nobody can sign in to.

export interface SignInConfig {
  /**
   * Who says who is at the browser. `stand-in` (tests, the sandbox) is a page that lets anyone in as the owner, so it
   * runs only on a server that nothing but this computer reaches.
   */
  provider: { kind: "workos"; apiKey: string; clientId: string } | { kind: "stand-in" };
  /** The one account let in, by its verified address, in lower case. */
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

/** The sign-in of a server in the cortex role. Throws, naming every variable that is missing, rather than run without. */
export function loadSignIn(env: NodeJS.ProcessEnv, { exposed }: { exposed: boolean }): SignInConfig {
  // Trimmed: a value pasted into a host's form easily brings a line break.
  const read = (key: string): string => env[brandEnv(key)]?.trim() ?? "";
  const kind = read("SIGN_IN") || "workos";
  if (kind !== "workos" && kind !== "stand-in") {
    throw new Error(`${brandEnv("SIGN_IN")} must be workos or stand-in, not "${kind}"`);
  }
  if (kind === "stand-in") {
    if (exposed) {
      throw new Error(`${brandEnv("SIGN_IN")}=stand-in lets anyone in, so it can't be used with a public address`);
    }
    return {
      provider: { kind },
      ownerEmail: STAND_IN_OWNER,
      redirectUrl: null,
      cookieSecret: read(KEYS.cookieSecret) || randomBytes(32).toString("base64url"),
    };
  }
  const missing = Object.values(KEYS).filter((key) => !read(key));
  if (missing.length > 0) {
    throw new Error(
      `A cloud server needs sign-in. Set ${missing.map(brandEnv).join(", ")} (docs/features/cortex.md), ` +
        `or ${brandEnv("SIGN_IN")}=stand-in to try it on this computer`,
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
    provider: { kind, apiKey: read(KEYS.apiKey), clientId: read(KEYS.clientId) },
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
