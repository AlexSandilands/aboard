import {
  APP_SIGN_IN_PATH,
  APP_SIGN_IN_TOKEN_PATH,
  AppSignInExchange,
  AppSignInRequest,
  BRAND,
  CONNECT_CONFIRM_PATH,
  SIGN_IN_CALLBACK_PATH,
  SIGN_IN_PAGE_PATH,
  SIGN_IN_PATH,
  SIGN_OUT_PATH,
  PASSKEY_PATH,
  appDeviceName,
  type AppSignInSession,
  type Device,
} from "@repo/contracts";
import type { Context, Hono } from "hono";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import type { AppContext } from "../../app.ts";
import { STAND_IN_PATH, standInCode, type StandInAccount } from "../../integrations/signIn/standIn.ts";
import type { SignedIn, SignInProvider } from "../../integrations/signIn/types.ts";
import { logInfo, messageOf } from "../../integrations/util.ts";
import { scrub } from "../../logging.ts";
import type { AppSignInCodes } from "../../services/appSignIn.ts";
import type { DevicesService } from "../../services/devices.ts";
import type { FailureLimit } from "../../services/failureLimit.ts";
import { publicOrigin, type SignInConfig } from "../../signInConfig.ts";
import {
  clearSessionCookie,
  readConnectingCookie,
  readSessionCookie,
  sessionCookieFor,
  setConnectingCookie,
  setSessionCookie,
  setSigningInCookie,
  takeSigningInCookie,
  type SigningIn,
} from "../authCookies.ts";
import { browserName } from "../browserName.ts";
import { clientAddressOf, deviceOf, fromPage, isLocalOwner } from "../caller.ts";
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

/**
 * The desktop app's question posts to this server, which answers with a redirect to the app on the owner's computer.
 * A browser holds that redirect to `form-action` too, so the question's page allows the one address it ever goes to.
 */
const APP_QUESTION_FORM_TO = ["http://127.0.0.1:*"];

/** A small page of the server's own: the web app isn't there before sign-in. `actions` is HTML. */
export function page(
  c: Context,
  status: 200 | 400 | 403 | 429 | 502,
  title: string,
  text: string,
  actions = "",
  /** Where its forms may lead beside this server: a browser checks the redirect after a post too. */
  formTo: readonly string[] = [],
  /** A script of this server's to run, the passkey pages' only: a passkey can't be asked for without one. */
  script?: string,
): Response {
  c.header("cache-control", "no-store");
  let csp = formTo.length ? PAGE_CSP.replace("form-action 'self'", `form-action 'self' ${formTo.join(" ")}`) : PAGE_CSP;
  if (script) csp = csp.replace("default-src 'none';", "default-src 'none'; script-src 'self';");
  c.header("content-security-policy", csp);
  return c.html(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(`${title} · ${BRAND.name}`)}</title>${script ? `<script src="${escapeHtml(script)}" defer></script>` : ""}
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
label{display:block;margin:0 0 .25rem;font-size:13px;color:light-dark(#5c5c63,#a5a5ad)}
input{box-sizing:border-box;width:100%;margin:0 0 .75rem;padding:.5rem .6rem;border-radius:.5rem;border:1px solid light-dark(#d4d4d8,#3d3d42);background:transparent;color:inherit;font:inherit}
button:disabled{opacity:.5;cursor:default}.status{margin:.75rem 0 0}.status:empty{display:none}
.tag{display:inline-block;margin-left:.35rem;padding:0 .4rem;border-radius:.3rem;font-size:12px;background:light-dark(#efeff1,#2b2b2f);color:light-dark(#5c5c63,#a5a5ad)}
main>:last-child{margin-bottom:0}
</style></head><body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p>${actions}</main></body></html>`,
    status,
  );
}

/**
 * Sends the browser to sign in, and back to `returnTo`. With `connect`, an app's request to connect, the sign-in goes on
 * to its confirm page instead of signing this browser in (ADR 0035).
 */
export type StartSignIn = (c: Context, options: { returnTo: string; connect?: string }) => Promise<Response>;

/** Where a sign-in goes once the owner is known: the page it set out from, or an app's confirm page. */
export type PendingSignIn = Pick<SigningIn, "returnTo" | "connect">;

/** How the owner signs in, whichever provider says who they are (ADR 0026, ADR 0041). */
export interface SignInFlow {
  start: StartSignIn;
  /**
   * Where every provider ends: the owner check, then this browser's device and session cookie, or the app's confirm page.
   * Anyone else gets a refusal that says nothing about who they signed in as.
   */
  finish: (c: Context, who: SignedIn, pending: PendingSignIn) => Promise<Response>;
  /** The browser this request's cookie belongs to, or this computer's owner at a page with `local`. */
  browserOf: (c: Context) => Promise<Device | null>;
  /** This server's address as browsers reach it. */
  origin: () => string;
}

/** Whether the account is the owner's: by its verified address, or by a passkey, which only the owner has. */
export const isOwner = (who: SignedIn, ownerEmail: string): boolean =>
  "passkey" in who || (who.emailVerified && who.email.toLowerCase() === ownerEmail);

export function createSignInFlow({
  signIn,
  provider,
  config,
  devices,
}: {
  signIn: SignInConfig;
  provider: SignInProvider;
  /** Read on each call: a port asked for as 0 is only known once the server listens. */
  config: { readonly port: number };
  devices: Pick<DevicesService, "add" | "revoke" | "verify">;
}): SignInFlow {
  const origin = () => publicOrigin(signIn, config.port);

  const browserOf = async (c: Context): Promise<Device | null> => {
    // The owner `local` sign-in let in from this computer has no cookie (ADR 0041): at a page, not an agent there.
    const owner = deviceOf(c);
    if (isLocalOwner(owner)) return fromPage(c) ? owner : null;
    const token = await readSessionCookie(c, signIn);
    const device = token ? devices.verify(token) : null;
    return device?.kind === "browser" ? device : null;
  };

  const finish: SignInFlow["finish"] = async (c, who, pending) => {
    if (!isOwner(who, signIn.ownerEmail)) {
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
  };

  const start: StartSignIn = async (c, { returnTo, connect }) => {
    const pending: PendingSignIn = { returnTo, ...(connect ? { connect } : {}) };
    c.header("cache-control", "no-store");
    switch (provider.kind) {
      case "none":
        return c.redirect("/");
      case "header": {
        const account = await provider.identify(c);
        if (!account) return nobodyNamed(c);
        if (!isOwner(account, signIn.ownerEmail)) return notTheTailnetOwner(c, account.email);
        // Finished on the way back, as a redirect's is: an app's connecting cookie, set in this response, is only
        // there on the next request.
        const state = random();
        await setSigningInCookie(c, signIn.cookieSecret, { state, codeVerifier: random(), ...pending });
        return c.redirect(`${SIGN_IN_CALLBACK_PATH}?${new URLSearchParams({ state }).toString()}`);
      }
      case "ceremony":
        // The passkey's challenge is the verifier: random, and good for this browser's one sign-in.
        await setSigningInCookie(c, signIn.cookieSecret, { state: random(), codeVerifier: random(), ...pending });
        return c.redirect(PASSKEY_PATH);
      case "redirect": {
        const state = random();
        const codeVerifier = random();
        const nonce = random();
        await setSigningInCookie(c, signIn.cookieSecret, { state, codeVerifier, nonce, ...pending });
        const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
        const redirectUrl = `${origin()}${SIGN_IN_CALLBACK_PATH}`;
        try {
          return c.redirect(await provider.authorizationUrl({ state, codeChallenge, nonce, redirectUrl }));
        } catch (error) {
          // OpenID Connect reads where to send the browser from the provider, which may be down or misnamed.
          console.warn(scrub(`[sign-in] couldn't start a sign-in: ${messageOf(error)}`));
          return page(
            c,
            502,
            "Couldn't sign in",
            "The sign-in service couldn't be reached. The server's log says why.",
            `<a class="button primary" href="${SIGN_IN_PAGE_PATH}">Try again</a>`,
          );
        }
      }
    }
  };

  return { start, finish, browserOf, origin };
}

/** Tailscale named nobody: a tagged node, or a request through Funnel, which carries no tailnet login. */
const nobodyNamed = (c: Context) =>
  page(
    c,
    403,
    "Tailscale didn't say who you are",
    "Open the board from a device signed in to your tailnet as its owner. Tagged devices and Funnel carry no login.",
  );

/** Someone else's tailnet login. Named, so they can tell which account this device is signed in to Tailscale with. */
const notTheTailnetOwner = (c: Context, login: string) =>
  page(
    c,
    403,
    "Not the owner",
    `This device is signed in to Tailscale as ${login}, and this board has another owner. Sign in to Tailscale as the owner on this device, or open the board from one that is.`,
  );

export const signInAgain = (label: string) =>
  `<a class="button primary" href="${SIGN_IN_PATH}">${escapeHtml(label)}</a>`;

/**
 * Signing in and out of a cloud server (docs/features/cortex.md#sign-in-and-devices). The guard lets these through
 * without a credential, so each checks for itself what it is given.
 */
export function registerAuthRoutes(
  app: Hono,
  { config }: { config: Pick<AppContext["config"], "webDist"> },
  {
    signIn,
    provider,
    flow,
    failures,
    appCodes,
    devices,
  }: {
    signIn: SignInConfig;
    provider: SignInProvider;
    flow: SignInFlow;
    /** Each failure is a call to the sign-in service that anyone can cause, and it limits how many we may make. */
    failures: FailureLimit;
    /** The codes the owner's yes makes for the desktop app; the server's, as a code may come back to any board. */
    appCodes: AppSignInCodes;
    devices: DevicesService;
  },
): void {
  const { origin, browserOf } = flow;

  app.get(SIGN_IN_PAGE_PATH, async (c) => {
    const returnTo = safeReturnTo(c.req.query("returnTo"), origin());
    // Back here after signing in, in this tab or another: there is nothing left to ask.
    if (await browserOf(c)) {
      c.header("cache-control", "no-store");
      return c.redirect(`${origin()}${returnTo}`);
    }
    const query = returnTo === "/" ? "" : `?${new URLSearchParams({ returnTo }).toString()}`;
    const href = escapeHtml(`${SIGN_IN_PATH}${query}`);
    if (provider.kind === "header") {
      // Nothing to ask for: Tailscale has said who this is, so the page says it too, before anything is signed in.
      const account = await provider.identify(c);
      if (!account) return nobodyNamed(c);
      if (!isOwner(account, signIn.ownerEmail)) return notTheTailnetOwner(c, account.email);
      return page(
        c,
        200,
        `Sign in to ${BRAND.name}`,
        "This board is private. Tailscale says this device is signed in to your tailnet as its owner.",
        `<a class="button primary" href="${href}">Sign in as ${escapeHtml(account.email)}</a>`,
      );
    }
    const label = provider.kind === "ceremony" ? "Sign in with a passkey" : "Sign in";
    return page(
      c,
      200,
      `Sign in to ${BRAND.name}`,
      "This board is private. Sign in as its owner to open it.",
      `<a class="button primary" href="${href}">${label}</a>`,
    );
  });

  app.get(SIGN_IN_PATH, (c) => flow.start(c, { returnTo: safeReturnTo(c.req.query("returnTo"), origin()) }));

  app.get(SIGN_IN_CALLBACK_PATH, async (c) => {
    const pending = await takeSigningInCookie(c, signIn.cookieSecret);
    const { state, code } = c.req.query();
    // Without this a link could sign someone into a session that another person started.
    const ours = (provider.kind === "redirect" || provider.kind === "header") && pending && state;
    if (!ours || !same(state, pending.state)) {
      return page(
        c,
        400,
        "Sign in again",
        "This sign-in took too long or began in another tab.",
        signInAgain("Sign in"),
      );
    }
    if (provider.kind === "header") {
      // Asked again: the request that set out is gone, and this one has to be the owner's too.
      const account = await provider.identify(c);
      if (!account) return nobodyNamed(c);
      if (!isOwner(account, signIn.ownerEmail)) return notTheTailnetOwner(c, account.email);
      return flow.finish(c, account, pending);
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
      account = await provider.exchange({
        code,
        codeVerifier: pending.codeVerifier,
        nonce: pending.nonce ?? "",
        redirectUrl: `${origin()}${SIGN_IN_CALLBACK_PATH}`,
        startedAt: pending.at,
      });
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
    return flow.finish(c, account, pending);
  });

  app.post(SIGN_OUT_PATH, async (c) => {
    const device = await browserOf(c);
    // This computer under `local` has no credential to revoke, and is let in again on the next page anyway.
    if (device && isLocalOwner(device)) return c.redirect("/", 303);
    if (device) devices.revoke(device.id);
    clearSessionCookie(c);
    return c.redirect(SIGNED_OUT_PATH, 303);
  });

  app.get(SIGNED_OUT_PATH, (c) =>
    page(c, 200, "Signed out", "This browser can't open the board until you sign in again.", signInAgain("Sign in")),
  );

  registerAppSignIn(app, { origin, browserOf, devices, signIn, failures, appCodes });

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

/**
 * Where the desktop app's answer goes: the app, listening on the owner's computer. Only ever 127.0.0.1, whatever the
 * request asked, so the code can't be sent anywhere else.
 */
const appAnswerUrl = (request: AppSignInRequest, answer: { code: string } | { error: "cancelled" }): string =>
  `http://127.0.0.1:${request.port}/?${new URLSearchParams({ state: request.state, ...answer }).toString()}`;

const hidden = (request: AppSignInRequest) =>
  Object.entries<string | number>(request)
    .map(([name, value]) => `<input type="hidden" name="${name}" value="${escapeHtml(String(value))}">`)
    .join("");

/**
 * Signing the desktop app in through the browser (ADR 0036, docs/features/cortex.md#the-desktop-app). The owner's browser
 * is asked, and says yes with its own session; the app gets a session of its own, a `browser` device revoked by itself.
 */
function registerAppSignIn(
  app: Hono,
  {
    origin,
    browserOf,
    devices,
    signIn,
    failures,
    appCodes,
  }: {
    origin: () => string;
    browserOf: (c: Context) => Promise<Device | null>;
    devices: DevicesService;
    signIn: SignInConfig;
    failures: FailureLimit;
    appCodes: AppSignInCodes;
  },
): void {
  const notTheAppsLink = (c: Context) =>
    page(
      c,
      400,
      "This link isn't the app's",
      `The ${BRAND.name} app makes this link when you sign it in. Start again from the app.`,
    );

  app.get(APP_SIGN_IN_PATH, async (c) => {
    const request = AppSignInRequest.safeParse(c.req.query());
    if (!request.success) return notTheAppsLink(c);
    // Signed in or not, the owner is asked: a browser that was signed in already says yes to nothing by itself.
    if (!(await browserOf(c))) {
      const returnTo = `${APP_SIGN_IN_PATH}?${new URLSearchParams(c.req.query()).toString()}`;
      c.header("cache-control", "no-store");
      return c.redirect(`${origin()}${SIGN_IN_PAGE_PATH}?${new URLSearchParams({ returnTo }).toString()}`);
    }
    const name = appDeviceName(BRAND.name, request.data.computer);
    return page(
      c,
      200,
      "Let the desktop app on this computer sign in?",
      `It gets a session of its own, called “${name}”, for 90 days. Revoke it any time in Settings, under Devices. Say yes only if you just asked for this in the app.`,
      `<form method="post" action="${APP_SIGN_IN_PATH}">${hidden(request.data)}` +
        `<button class="primary" name="decision" value="allow">Let the app sign in</button></form>` +
        `<form method="post" action="${APP_SIGN_IN_PATH}">${hidden(request.data)}` +
        `<button name="decision" value="cancel">Cancel</button></form>`,
      APP_QUESTION_FORM_TO,
    );
  });

  app.post(APP_SIGN_IN_PATH, async (c) => {
    const form = await c.req.parseBody();
    const request = AppSignInRequest.safeParse(form);
    if (!request.success) return notTheAppsLink(c);
    c.header("cache-control", "no-store");
    if (form.decision !== "allow") return c.redirect(appAnswerUrl(request.data, { error: "cancelled" }), 303);
    if (!(await browserOf(c))) {
      return page(c, 403, "Sign in first", "Only the owner's browser can let the app in.", signInAgain("Sign in"));
    }
    const code = appCodes.issue({ challenge: request.data.challenge, computer: request.data.computer });
    logInfo(console, "sign-in", "the owner let the desktop app sign in");
    return c.redirect(appAnswerUrl(request.data, { code }), 303);
  });

  app.post(APP_SIGN_IN_TOKEN_PATH, async (c) => {
    c.header("cache-control", "no-store");
    const address = clientAddressOf(c);
    if (failures.exceeded(address)) return c.json({ error: "Too many tries. Wait a minute." }, 429);
    const input = AppSignInExchange.safeParse(await c.req.json().catch(() => null));
    const redeemed = input.success ? appCodes.redeem(input.data.code, input.data.secret) : null;
    if (!redeemed) {
      failures.failed(address);
      return c.json({ error: "That code is used, expired or not this app's." }, 400);
    }
    const { device, token } = devices.add({ kind: "browser", name: appDeviceName(BRAND.name, redeemed.computer) });
    const cookie = await sessionCookieFor(signIn, token, device.expiresAt!);
    logInfo(console, "sign-in", `the desktop app signed in (${device.name})`);
    return c.json({
      cookie: { ...cookie, expiresAt: device.expiresAt! },
      device: { id: device.id, name: device.name },
    } satisfies AppSignInSession);
  });
}
