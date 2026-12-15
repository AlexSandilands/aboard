import {
  BRAND,
  CONNECT_CONFIRM_PATH,
  SIGN_IN_CALLBACK_PATH,
  SIGN_IN_PAGE_PATH,
  SIGN_IN_PATH,
  SIGN_OUT_PATH,
  type Device,
} from "@repo/contracts";
import type { Context, Hono } from "hono";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import type { AppContext } from "../../app.ts";
import { STAND_IN_PATH, standInCode, type StandInAccount } from "../../integrations/signIn/standIn.ts";
import type { SignInProvider } from "../../integrations/signIn/types.ts";
import { logInfo, messageOf } from "../../integrations/util.ts";
import { scrub } from "../../logging.ts";
import type { DevicesService } from "../../services/devices.ts";
import type { FailureLimit } from "../../services/failureLimit.ts";
import { publicOrigin, type SignInConfig } from "../../signInConfig.ts";
import {
  clearSessionCookie,
  readConnectingCookie,
  readSessionCookie,
  setConnectingCookie,
  setSessionCookie,
  setSigningInCookie,
  takeSigningInCookie,
} from "../authCookies.ts";
import { browserName } from "../browserName.ts";
import { clientAddressOf } from "../caller.ts";
import { SIGNED_OUT_PATH } from "../publicGuard.ts";

const random = () => randomBytes(32).toString("base64url");

const same = (a: string, b: string): boolean => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * The longest way back, as the cookie holds it: encoded, where one character can take fifteen. A browser drops a
 * cookie over 4 KB, and the sign-in with it, so a longer way back is left out instead.
 */
const MAX_RETURN_TO = 3000;

/** `returnTo` as a page of this server, or its start page: never a way to send someone to another site. */
export function safeReturnTo(returnTo: string | undefined, origin: string): string {
  if (!returnTo?.startsWith("/") || !URL.canParse(returnTo, origin)) return "/";
  const url = new URL(returnTo, origin);
  const path = url.pathname + url.search + url.hash;
  return url.origin === origin && encodeURIComponent(path).length <= MAX_RETURN_TO ? path : "/";
}

export const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

// `connect-src` is for the owner at the browser's console, where a device can be added without a web app. The
// pages run no script of their own.
const PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

/** A small page of the server's own: the web app isn't there before sign-in. `actions` is HTML. */
export function page(
  c: Context,
  status: 200 | 400 | 403 | 429 | 502,
  title: string,
  text: string,
  actions = "",
  /** Where its forms may lead beside this server: a browser checks the redirect after a post too. */
  formTo: readonly string[] = [],
): Response {
  c.header("cache-control", "no-store");
  c.header(
    "content-security-policy",
    formTo.length ? PAGE_CSP.replace("form-action 'self'", `form-action 'self' ${formTo.join(" ")}`) : PAGE_CSP,
  );
  return c.html(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(`${title} · ${BRAND.name}`)}</title>
<style>
:root{color-scheme:light dark}
body{margin:0;min-height:100vh;display:grid;place-items:center;font:15px/1.5 system-ui,sans-serif;background:light-dark(#f6f6f7,#161618);color:light-dark(#1c1c1f,#ececee)}
main{box-sizing:border-box;width:min(24rem,calc(100vw - 2rem));padding:1.75rem;border-radius:.75rem;background:light-dark(#fff,#202023);border:1px solid light-dark(#e2e2e5,#323236)}
h1{margin:0 0 .5rem;font-size:1.15rem}p{margin:0 0 1.25rem;color:light-dark(#5c5c63,#a5a5ad)}
form,a.button{display:block;margin:0 0 .5rem}
button,a.button{box-sizing:border-box;width:100%;padding:.55rem 1rem;border-radius:.5rem;border:1px solid light-dark(#d4d4d8,#3d3d42);background:transparent;color:inherit;font:inherit;text-align:center;text-decoration:none;cursor:pointer}
.primary{background:light-dark(#1c1c1f,#ececee)!important;color:light-dark(#fff,#161618)!important}
:focus-visible{outline:2px solid #4c8dff;outline-offset:2px}
ul{margin:0 0 1.25rem;padding-left:1.1rem;color:light-dark(#5c5c63,#a5a5ad)}li{margin:0 0 .35rem}
strong{color:light-dark(#1c1c1f,#ececee);font-weight:600}.note{font-size:13px}.where{overflow-wrap:anywhere}
.tag{display:inline-block;margin-left:.35rem;padding:0 .4rem;border-radius:.3rem;font-size:12px;background:light-dark(#efeff1,#2b2b2f);color:light-dark(#5c5c63,#a5a5ad)}
</style></head><body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p>${actions}</main></body></html>`,
    status,
  );
}

/**
 * Sends the browser to the sign-in service, and back to `returnTo`. With `connect`, an app's request to connect, the
 * callback goes on to its confirm page instead of signing this browser in (ADR 0035).
 */
export type StartSignIn = (c: Context, options: { returnTo: string; connect?: string }) => Promise<Response>;

export function signInStarter({
  signIn,
  provider,
  port,
}: {
  signIn: SignInConfig;
  provider: SignInProvider;
  port: number;
}): StartSignIn {
  const redirectUrl = signIn.redirectUrl ?? `${publicOrigin(signIn, port)}${SIGN_IN_CALLBACK_PATH}`;
  return async (c, { returnTo, connect }) => {
    const state = random();
    const codeVerifier = random();
    await setSigningInCookie(c, signIn.cookieSecret, {
      state,
      codeVerifier,
      returnTo,
      ...(connect ? { connect } : {}),
    });
    c.header("cache-control", "no-store");
    const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
    return c.redirect(provider.authorizationUrl({ state, codeChallenge, redirectUrl }));
  };
}

const signInAgain = (label: string) => `<a class="button primary" href="${SIGN_IN_PATH}">${escapeHtml(label)}</a>`;

/**
 * Signing in and out of a cloud server (docs/features/cortex.md#sign-in-and-devices). The guard lets these through
 * without a credential, so each checks for itself what it is given.
 */
export function registerAuthRoutes(
  app: Hono,
  { config, devices }: { config: Pick<AppContext["config"], "port" | "webDist">; devices: DevicesService },
  {
    signIn,
    provider,
    failures,
  }: {
    signIn: SignInConfig;
    provider: SignInProvider;
    /** Each failure is a call to the sign-in service that anyone can cause, and it limits how many we may make. */
    failures: FailureLimit;
  },
): void {
  const origin = () => publicOrigin(signIn, config.port);

  const startSignIn = signInStarter({ signIn, provider, port: config.port });

  /** The browser this request's cookie belongs to. */
  const browserOf = async (c: Context): Promise<Device | null> => {
    const token = await readSessionCookie(c, signIn);
    const device = token ? devices.verify(token) : null;
    return device?.kind === "browser" ? device : null;
  };

  app.get(SIGN_IN_PAGE_PATH, async (c) => {
    const returnTo = safeReturnTo(c.req.query("returnTo"), origin());
    // Back here after signing in, in this tab or another: there is nothing left to ask.
    if (await browserOf(c)) {
      c.header("cache-control", "no-store");
      return c.redirect(`${origin()}${returnTo}`);
    }
    const query = returnTo === "/" ? "" : `?${new URLSearchParams({ returnTo }).toString()}`;
    return page(
      c,
      200,
      `Sign in to ${BRAND.name}`,
      "This board is private. Sign in as its owner to open it.",
      `<a class="button primary" href="${escapeHtml(`${SIGN_IN_PATH}${query}`)}">Sign in</a>`,
    );
  });

  app.get(SIGN_IN_PATH, (c) => startSignIn(c, { returnTo: safeReturnTo(c.req.query("returnTo"), origin()) }));

  app.get(SIGN_IN_CALLBACK_PATH, async (c) => {
    const pending = await takeSigningInCookie(c, signIn.cookieSecret);
    const { state, code } = c.req.query();
    // Without this a link could sign someone into a session that another person started.
    if (!pending || !state || !same(state, pending.state)) {
      return page(
        c,
        400,
        "Sign in again",
        "This sign-in took too long or began in another tab.",
        signInAgain("Sign in"),
      );
    }
    if (!code) {
      return page(c, 400, "Not signed in", "The sign-in was cancelled or didn't finish.", signInAgain("Try again"));
    }
    const address = clientAddressOf(c);
    if (failures.exceeded(address)) {
      return page(c, 429, "Too many tries", "Wait a minute, then sign in again.", signInAgain("Try again"));
    }
    const succeeded = failures.failed(address);
    let account;
    try {
      account = await provider.exchange({ code, codeVerifier: pending.codeVerifier });
      succeeded();
    } catch (error) {
      console.warn(scrub(`[sign-in] couldn't confirm a sign-in: ${messageOf(error)}`));
      return page(
        c,
        502,
        "Couldn't sign in",
        "The sign-in service didn't confirm it. The server's log says why.",
        signInAgain("Try again"),
      );
    }
    if (!account.emailVerified || account.email.toLowerCase() !== signIn.ownerEmail) {
      logInfo(console, "sign-in", "refused an account that isn't the owner's");
      return page(
        c,
        403,
        "Not the owner",
        "This board has one owner, and you signed in as someone else.",
        signInAgain("Use another account"),
      );
    }
    if (pending.connect !== undefined) {
      // Signed in to connect an app: that request may go on to its confirm page, and this browser stays as it was.
      const connecting = await readConnectingCookie(c, signIn.cookieSecret);
      if (!connecting || connecting.nonce !== pending.connect) {
        return page(c, 400, "Start again from the app", "This connection took too long or began in another tab.");
      }
      await setConnectingCookie(c, signIn.cookieSecret, { ...connecting, signedIn: true });
      logInfo(console, "sign-in", "the owner signed in to connect an app");
      c.header("cache-control", "no-store");
      return c.redirect(`${origin()}${CONNECT_CONFIRM_PATH}`);
    }
    // A browser that signs in again gets a new credential, not a second row in the list.
    const before = await browserOf(c);
    const { device, token } = devices.add({
      kind: "browser",
      name: before?.name ?? browserName(c.req.header("user-agent")),
    });
    if (before) devices.revoke(before.id);
    await setSessionCookie(c, signIn, token, device.expiresAt!);
    logInfo(console, "sign-in", `the owner signed in (${device.name})`);
    c.header("cache-control", "no-store");
    // The whole address: a path that starts with two slashes would name another host.
    return c.redirect(`${origin()}${pending.returnTo}`);
  });

  app.post(SIGN_OUT_PATH, async (c) => {
    const device = await browserOf(c);
    if (device) devices.revoke(device.id);
    clearSessionCookie(c);
    return c.redirect(SIGNED_OUT_PATH, 303);
  });

  app.get(SIGNED_OUT_PATH, (c) =>
    page(c, 200, "Signed out", "This browser can't open the board until you sign in again.", signInAgain("Sign in")),
  );

  if (signIn.provider.kind === "stand-in") {
    app.get(STAND_IN_PATH, (c) => {
      const { state = "", code_challenge: challenge = "" } = c.req.query();
      const button = (account: StandInAccount, label: string, kind = "") => {
        const query = new URLSearchParams({ state, code: standInCode(account, challenge) }).toString();
        return `<a class="button ${kind}" href="${escapeHtml(`${SIGN_IN_CALLBACK_PATH}?${query}`)}">${label}</a>`;
      };
      return page(
        c,
        200,
        "Stand-in sign-in",
        "For trying the server on this computer. It checks nothing.",
        button("owner", "Sign in as the owner", "primary") + button("stranger", "Sign in as someone else"),
      );
    });
  }

  // A checkout whose web app isn't built has none to show there.
  if (!config.webDist || !existsSync(config.webDist)) {
    app.get("/", (c) =>
      page(
        c,
        200,
        "Signed in",
        "This server's web app isn't built. Agents and apps reach the board with a credential of their own.",
        `<form method="post" action="${SIGN_OUT_PATH}"><button>Sign out</button></form>`,
      ),
    );
  }
}
