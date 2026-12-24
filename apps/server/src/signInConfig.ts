import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { SIGN_IN_CALLBACK_PATH, brandEnv, type SignInKind } from "@repo/contracts";
import { z } from "zod";
import type { ServerBind } from "./config.ts";
import { createPrivateJson, readPrivateJson } from "./privateFile.ts";

// What a cloud server is told about signing in and the proxy before it (docs/features/cortex.md#sign-in-and-devices,
// ADR 0026, ADR 0041). Read once, at the start, which fails rather than leave a server open or one nobody can sign in to.

/** Who says who is at the browser, and what it needs to. */
export type SignInProviderConfig =
  /** Nobody signs in, and a caller on this computer is the owner (ADR 0041). Never on an exposed address. */
  | { kind: "local" }
  /** A page that lets anyone in as the owner (tests, the sandbox): only where nothing but this computer reaches. */
  | { kind: "stand-in" }
  /** `tailscale serve` names the tailnet login of whoever is at the browser. Only behind it, on this computer alone. */
  | { kind: "tailscale" }
  /** Any OpenID Connect provider the owner brings: Google, Authentik, Pocket ID, Keycloak. */
  | { kind: "oidc"; issuer: string; clientId: string; clientSecret: string }
  /** The owner's own passkeys, which the server keeps the public keys of. No outside service. */
  | { kind: "passkey" }
  | { kind: "workos"; apiKey: string; clientId: string };

export interface SignInConfig {
  provider: SignInProviderConfig;
  /**
   * The one account let in, by its verified address (or tailnet login), in lower case. Empty where no address is asked
   * for: with `local` nobody signs in, and a passkey is the owner's by being one.
   */
  ownerEmail: string;
  /**
   * The address browsers reach the server at, with no slash at the end: the only one it answers to, and where a sign-in
   * service sends the browser back. Null with `local` and the stand-in: this computer's own, at its port.
   */
  origin: string | null;
  /** Signs the cookies. A new one signs every browser out. */
  cookieSecret: string;
}

/** The proxies whose headers the server knows how to check (http/proxy.ts). */
export const PROXIES = ["railway", "caddy", "tailscale"] as const;

/** The proxy whose headers are believed, or null for none: then a request that carries any is refused. */
export type TrustedProxy = (typeof PROXIES)[number] | null;

export const STAND_IN_OWNER = "owner@example.com";

/** What `brandEnv("SIGN_IN")` may name, as the error lists them. */
const SIGN_IN_KINDS = [
  "local",
  "tailscale",
  "oidc",
  "passkey",
  "workos",
  "stand-in",
] as const satisfies readonly SignInKind[];

/** The ways that check who is at the browser, which an exposed server may use. */
const CHECKED = "passkey, oidc, tailscale or workos";

const MIN_COOKIE_SECRET = 32;
const LOOPBACK_NAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** The variables each provider needs, beside `COOKIE_SECRET`: `brandEnv("OIDC_ISSUER")` and so on. */
const NEEDS = {
  tailscale: ["PUBLIC_URL", "OWNER_EMAIL"],
  oidc: ["PUBLIC_URL", "OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "OWNER_EMAIL"],
  passkey: ["PUBLIC_URL"],
  // Its redirect URL may name the address instead, which is how a server set up before `PUBLIC_URL` keeps working.
  workos: ["PUBLIC_URL", "WORKOS_API_KEY", "WORKOS_CLIENT_ID", "OWNER_EMAIL"],
} as const;

/** `value` as an https address (http for this computer only) with nothing after its host, or throws naming `name`. */
function httpsUrl(name: string, value: string, { path = "/" }: { path?: string } = {}): URL {
  const example = `https://<address>${path === "/" ? "" : path}`;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be a whole address, like ${example}`);
  }
  if (url.pathname !== path || url.search || url.hash || url.username || url.password) {
    throw new Error(
      path === "/"
        ? `${name} must be the server's address and nothing after it, like ${example}`
        : `${name} must be the server's address followed by ${path}, like ${example}`,
    );
  }
  // The credential cookie is only ever sent over https, and nobody else should read it on the way.
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK_NAMES.has(url.hostname))) {
    throw new Error(`${name} must start with https:// (http:// works for this computer's own address only)`);
  }
  return url;
}

/**
 * The sign-in of a server in the cortex role. Throws, naming every variable that is missing, rather than run without.
 * `bind` and `proxy` say who can reach it: a provider that checks nobody never runs where anyone else can.
 */
export function loadSignIn(
  env: NodeJS.ProcessEnv,
  {
    bind,
    proxy,
    keptCookieSecret,
    platform = process.platform,
  }: {
    bind: ServerBind;
    proxy: TrustedProxy;
    /**
     * The secret this server made at its first start and kept in its data dir (`keepCookieSecret`), for sign-ins that
     * ask for none. Without it each start would make another, and nothing sealed before a restart could be read.
     */
    keptCookieSecret?: () => string;
    platform?: NodeJS.Platform;
  },
): SignInConfig {
  /** It listens on a public address or behind a proxy. */
  const exposed = bind === "public" || proxy !== null;
  /** Other computers can reach it at all. */
  const network = bind !== "loopback" || proxy !== null;
  // Trimmed: a value pasted into a host's form easily brings a line break.
  const read = (key: string): string => env[brandEnv(key)]?.trim() ?? "";
  const variable = brandEnv("SIGN_IN");
  // Unset, it is WorkOS, which won't start without its variables: `local` lets in whoever is on this computer, so it is
  // only ever chosen (the first run on this computer sets it), never assumed.
  const chosen = read("SIGN_IN");
  const kind = chosen || "workos";
  const known = SIGN_IN_KINDS.find((name) => name === kind);
  if (!known) throw new Error(`${variable} must be ${SIGN_IN_KINDS.join(", ")}, not "${kind}"`);
  const anyCookieSecret = () => read("COOKIE_SECRET") || keptCookieSecret?.() || newCookieSecret();

  if (known === "local") {
    if (exposed) {
      throw new Error(
        `${variable}=local lets in whoever is on this computer, and behind a public address or a proxy everyone looks ` +
          `as if they were. Use ${variable}=${CHECKED} there`,
      );
    }
    return { provider: { kind: known }, ownerEmail: "", origin: null, cookieSecret: anyCookieSecret() };
  }
  if (known === "stand-in") {
    if (network) {
      throw new Error(
        `${variable}=stand-in lets anyone in, so it can't be used with a public address or another computer's`,
      );
    }
    return { provider: { kind: known }, ownerEmail: STAND_IN_OWNER, origin: null, cookieSecret: anyCookieSecret() };
  }
  if (known === "tailscale" && (proxy !== "tailscale" || bind !== "loopback")) {
    // Only `tailscale serve` on this computer says who is at the browser; anything else could say it instead.
    throw new Error(
      `${variable}=tailscale needs ${brandEnv("PROXY")}=tailscale and ${brandEnv("BIND")}=loopback (unset, or set so ` +
        "in the image): it believes the login `tailscale serve` names, so the server may only be reached through it",
    );
  }
  if (known === "tailscale" && platform === "win32") {
    // The login is believed only on a Unix socket `tailscale serve` connects to (integrations/signIn/serveSocket.ts), which serve
    // offers on Linux, macOS and BSD alone.
    throw new Error(
      `${variable}=tailscale needs \`tailscale serve\` to reach the server on a Unix socket, which it can't on Windows. ` +
        `Use ${variable}=passkey behind \`tailscale serve\` instead`,
    );
  }

  const needs: readonly string[] = [...NEEDS[known], "COOKIE_SECRET"];
  const fallback = known === "workos" && !read("PUBLIC_URL") && read("WORKOS_REDIRECT_URL") ? ["PUBLIC_URL"] : [];
  const missing = needs.filter((key) => !read(key) && !fallback.includes(key));
  if (missing.length > 0) {
    const names = missing.map(brandEnv).join(", ");
    throw new Error(
      chosen
        ? `${variable}=${known} needs ${names} (docs/features/cortex.md#setting-up-sign-in)`
        : `A cloud server needs sign-in. Set ${variable} to ${CHECKED} and what it needs ` +
            `(docs/features/cortex.md#setting-up-sign-in): with WorkOS, the default, ${names}. Or ` +
            `${variable}=local for a server only this computer reaches`,
    );
  }
  const cookieSecret = read("COOKIE_SECRET");
  if (cookieSecret.length < MIN_COOKIE_SECRET) {
    throw new Error(
      `${brandEnv("COOKIE_SECRET")} must be at least ${MIN_COOKIE_SECRET} characters, such as the output of ` +
        "`openssl rand -base64 32`",
    );
  }
  const ownerEmail = read("OWNER_EMAIL").toLowerCase();
  if (needs.includes("OWNER_EMAIL") && !/^[^\s@,]+@[^\s@,]+$/.test(ownerEmail)) {
    throw new Error(
      known === "tailscale"
        ? `${brandEnv("OWNER_EMAIL")} must be one tailnet login, as the admin console lists it (alex@github, a@example.com)`
        : `${brandEnv("OWNER_EMAIL")} must be one email address`,
    );
  }
  const origin = originOf(read, known);
  const base = { ownerEmail: needs.includes("OWNER_EMAIL") ? ownerEmail : "", origin, cookieSecret };
  switch (known) {
    case "workos":
      return { ...base, provider: { kind: known, apiKey: read("WORKOS_API_KEY"), clientId: read("WORKOS_CLIENT_ID") } };
    case "oidc": {
      // As the provider writes it, a slash at the end too: the ID token has to name it exactly.
      const issuer = read("OIDC_ISSUER");
      httpsUrl(brandEnv("OIDC_ISSUER"), issuer, { path: URL.parse(issuer)?.pathname ?? "/" });
      return {
        ...base,
        provider: { kind: known, issuer, clientId: read("OIDC_CLIENT_ID"), clientSecret: read("OIDC_CLIENT_SECRET") },
      };
    }
    case "tailscale":
    case "passkey":
      return { ...base, provider: { kind: known } };
  }
}

/** The public address, from `PUBLIC_URL`, or for WorkOS set up before it, its redirect URL's. They must agree. */
function originOf(read: (key: string) => string, kind: SignInKind): string {
  const publicUrl = read("PUBLIC_URL");
  const origin = publicUrl ? httpsUrl(brandEnv("PUBLIC_URL"), publicUrl).origin : null;
  const redirect = kind === "workos" ? read("WORKOS_REDIRECT_URL") : "";
  if (!redirect) return origin!;
  const fromRedirect = httpsUrl(brandEnv("WORKOS_REDIRECT_URL"), redirect, { path: SIGN_IN_CALLBACK_PATH }).origin;
  if (origin !== null && origin !== fromRedirect) {
    throw new Error(
      `${brandEnv("WORKOS_REDIRECT_URL")} must be at ${brandEnv("PUBLIC_URL")}'s address (${origin}${SIGN_IN_CALLBACK_PATH}), ` +
        "or left out",
    );
  }
  return fromRedirect;
}

export function loadProxy(env: NodeJS.ProcessEnv): TrustedProxy {
  const value = env[brandEnv("PROXY")]?.trim() || null;
  if (value === null) return null;
  const proxy = PROXIES.find((name) => name === value);
  if (!proxy) throw new Error(`${brandEnv("PROXY")} must be ${PROXIES.join(", ")}, not "${value}"`);
  return proxy;
}

/** The address browsers reach a cloud server at, with no trailing slash. `port`: the one it listens on now. */
export function publicOrigin(signIn: Pick<SignInConfig, "origin">, port: number): string {
  return signIn.origin ?? `http://127.0.0.1:${port}`;
}

/**
 * A short name for the sign-in setup browsers' cookies are good under: the secret and the owner they are signed with
 * (http/authCookies.ts) and the address they are sent to. A device from another setup is still on the list, but its
 * cookie opens nothing here (ADR 0051). Too short to try secrets against.
 */
export const sessionMark = ({ cookieSecret, ownerEmail, origin }: Omit<SignInConfig, "provider">): string =>
  createHash("sha256")
    .update(JSON.stringify([cookieSecret, ownerEmail, origin]))
    .digest("hex")
    .slice(0, 8);

const newCookieSecret = () => randomBytes(32).toString("base64url");

/** The file in a Cortex's data dir that keeps the cookie secret a sign-in with no variable for it made. */
export const COOKIE_SECRET_FILE = "cookie-secret.json";

/**
 * The cookie secret kept in `homeDir`, made at the first start. Readable by the user only, like the other credentials
 * there (privateFile.ts). Two servers starting at once on one folder get the same one: the file is put in place only
 * where there is none, and the loser reads the winner's.
 */
export function keepCookieSecret(homeDir: string): string {
  const path = join(homeDir, COOKIE_SECRET_FILE);
  const kept = () => {
    const value = readPrivateJson(path);
    const parsed = KeptSecret.safeParse(value);
    if (value !== null && !parsed.success) {
      throw new Error(`${path} isn't a cookie secret: remove it, and sign in and connect GitHub again`);
    }
    return parsed.success ? parsed.data.secret : null;
  };
  const found = kept();
  if (found) return found;
  createPrivateJson(path, { secret: newCookieSecret() });
  return kept()!;
}

const KeptSecret = z.object({ secret: z.string().min(MIN_COOKIE_SECRET) });
