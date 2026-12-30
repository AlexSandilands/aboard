import {
  BRAND,
  PASSKEY_NEW_OPTIONS_PATH,
  PASSKEY_NEW_PATH,
  PASSKEY_OPTIONS_PATH,
  PASSKEY_PATH,
  PASSKEY_SCRIPT_PATH,
  escapeHtml,
} from "@repo/contracts";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import type { Context, Hono } from "hono";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { AppError } from "../../errors.ts";
import { logInfo } from "../../integrations/util.ts";
import type { FailureLimit } from "../../services/access/failureLimit.ts";
import type { PasskeysService } from "../../services/access/passkeys.ts";
import type { SignInConfig } from "../../signInConfig.ts";
import {
  setAddingPasskeyCookie,
  setSigningInCookie,
  takeAddingPasskeyCookie,
  takeSigningInCookie,
} from "../authCookies.ts";
import { browserName } from "../browserName.ts";
import { clientAddressOf } from "../caller.ts";
import { CANT_MANAGE } from "../managePaths.ts";
import { PASSKEY_SCRIPT } from "../passkeyScript.ts";
import { safeReturnTo, signInAgain, type PendingSignIn, type SignInFlow } from "./auth.ts";
import { page } from "../pages.ts";
import type { DevicesChange } from "../../serverMoves/index.ts";

/**
 * What the owner runs on the server's computer for a setup link: the first passkey, or one after losing them all. The
 * image runs its entrypoint, not the installed command (apps/cortex/Dockerfile).
 */
export const SETUP_COMMAND = `“${BRAND.id}-server sign-in setup” on its computer (in the Docker image, “node /app/entrypoint.mjs sign-in setup”)`;

const random = () => randomBytes(32).toString("base64url");

/** The longest name a passkey is listed by. */
const MAX_NAME = 60;

/**
 * What a browser's answer has to look like before the library reads it. The library checks every field it uses; this
 * only keeps a page that posts something else from reaching it.
 */
const Answer = z.looseObject({
  id: z.string().min(1).max(1024),
  rawId: z.string().max(1024),
  type: z.literal("public-key"),
  response: z.looseObject({ clientDataJSON: z.string() }),
  clientExtensionResults: z.looseObject({}),
});

function answerOf(value: unknown): unknown {
  if (typeof value !== "string") return null;
  try {
    const parsed = Answer.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Where a sign-in goes on to, as the passkey page's address and its script name it. */
const SignInTo = z.object({ returnTo: z.string().optional(), connect: z.string().max(100).optional() });

/** JSON in a page, where `</script>` in it would end the block. */
const jsonBlock = (id: string, value: unknown) =>
  `<script type="application/json" id="${id}">${JSON.stringify(value).replace(/</g, "\\u003c")}</script>`;

const status = `<p class="note status" id="passkey-status" role="status"></p>`;

/**
 * Signing in with a passkey, and adding one (docs/features/cortex.md#passkeys, ADR 0041). The guard lets these through
 * without a credential: signing in has the challenge in this browser's signing-in cookie, and adding a passkey needs
 * the owner's browser, one that can manage Cortex, or a setup link's code.
 */
export function registerPasskeyRoutes(
  app: Hono,
  {
    signIn,
    flow,
    failures,
    passkeys,
    refusal,
  }: {
    signIn: SignInConfig;
    flow: SignInFlow;
    failures: FailureLimit;
    passkeys: PasskeysService;
    /** Why no passkey is added now: the server moves away, or moved (`ServerMoves.devicesRefusal`). */
    refusal?: ((change?: DevicesChange) => string | null) | undefined;
  },
): void {
  const { origin, browserOf } = flow;
  /** A passkey is a way in for good, so a browser adds one by being signed in only if it can manage Cortex (ADR 0051). */
  const adds = async (c: Context) => (await browserOf(c))?.canManage ?? false;

  app.get(PASSKEY_SCRIPT_PATH, (c) =>
    c.body(PASSKEY_SCRIPT, 200, {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "no-cache",
    }),
  );

  const startAgain = (c: Context) =>
    page(c, 400, "Sign in again", "This sign-in took too long or began in another tab.", signInAgain("Sign in"));

  const tooMany = (c: Context) =>
    page(c, 429, "Too many tries", "Wait a minute, then try again.", signInAgain("Sign in"));

  const pendingOf = ({ returnTo, connect }: z.infer<typeof SignInTo>): PendingSignIn => ({
    returnTo: safeReturnTo(returnTo, origin()),
    ...(connect ? { connect } : {}),
  });

  /** Starts a sign-in with a fresh challenge, kept in this browser's cookie, where it takes the place of any before it. */
  const signInOptions = async (c: Context, pending: PendingSignIn) => {
    const challenge = random();
    await setSigningInCookie(c, signIn.cookieSecret, { state: random(), codeVerifier: challenge, ...pending });
    return passkeys.authenticationOptions({ origin: origin(), challenge });
  };

  app.get(PASSKEY_PATH, async (c) => {
    const to = SignInTo.safeParse(c.req.query());
    if (!to.success) return startAgain(c);
    const pending = pendingOf(to.data);
    // Signed in since, in this tab or another. An app's request to connect asks for the owner again all the same.
    if (pending.connect === undefined && (await browserOf(c))) {
      c.header("cache-control", "no-store");
      return c.redirect(`${origin()}${pending.returnTo}`);
    }
    if (passkeys.count() === 0) {
      return page(
        c,
        200,
        "No passkey yet",
        `This board has no passkey to sign in with. Run ${SETUP_COMMAND}, then open the link it prints on the device that is to hold the passkey.`,
      );
    }
    const options = await signInOptions(c, pending);
    return page(
      c,
      200,
      `Sign in to ${BRAND.name}`,
      "This board is private: sign in with a passkey you added to it, on this device or one near it.",
      jsonBlock("passkey-options", options) +
        `<form id="passkey" method="post" action="${PASSKEY_PATH}" data-ceremony="sign-in"` +
        ` data-options="${PASSKEY_OPTIONS_PATH}" data-return-to="${escapeHtml(pending.returnTo)}"` +
        ` data-connect="${escapeHtml(pending.connect ?? "")}">` +
        `<input type="hidden" name="response"><button class="primary">Sign in with a passkey</button></form>` +
        status,
      [],
      PASSKEY_SCRIPT_PATH,
    );
  });

  app.post(PASSKEY_OPTIONS_PATH, async (c) => {
    c.header("cache-control", "no-store");
    // A page of ours always says where it is; the guard has checked that it is this server.
    if (c.req.header("origin") === undefined) return c.json({ error: "Ask from the passkey page." }, 403);
    const to = SignInTo.safeParse(await c.req.json().catch(() => null));
    if (!to.success) return c.json({ error: "Ask from the passkey page." }, 400);
    return c.json(await signInOptions(c, pendingOf(to.data)));
  });

  app.post(PASSKEY_PATH, async (c) => {
    const address = clientAddressOf(c);
    if (failures.exceeded(address)) return tooMany(c);
    const pending = await takeSigningInCookie(c, signIn.cookieSecret);
    if (!pending) return startAgain(c);
    const response = answerOf((await c.req.parseBody()).response);
    if (!response) {
      return page(c, 400, "Not signed in", "The browser didn't send a passkey.", signInAgain("Try again"));
    }
    try {
      const passkey = await passkeys.authenticate(response as AuthenticationResponseJSON, {
        origin: origin(),
        challenge: pending.codeVerifier,
      });
      logInfo(console, "sign-in", `the owner signed in with the passkey “${passkey.name}”`);
      return flow.finish(c, { passkey: passkey.id }, pending);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      failures.failed(address);
      logInfo(console, "sign-in", `refused a passkey: ${error.message}`);
      return page(
        c,
        403,
        "Couldn't sign in",
        "That passkey isn't one of this board's, or it didn't check out.",
        signInAgain("Try again"),
      );
    }
  });

  app.get(PASSKEY_NEW_PATH, async (c) => {
    const signedIn = await adds(c);
    const returnTo = safeReturnTo(c.req.query("returnTo"), origin());
    return page(
      c,
      200,
      "Add a passkey",
      signedIn
        ? "Sign in with it from now on, on this device or one near it. The device asks you to unlock it."
        : "With the setup link, this device gets a passkey for the board and signs in with it. The device asks you to unlock it.",
      `<form id="passkey" method="post" action="${PASSKEY_NEW_PATH}" data-ceremony="register"` +
        ` data-options="${PASSKEY_NEW_OPTIONS_PATH}" data-signed-in="${signedIn}" data-return-to="${escapeHtml(returnTo)}">` +
        `<label for="passkey-name">Listed in Settings as</label>` +
        `<input id="passkey-name" name="name" maxlength="${MAX_NAME}" required value="${escapeHtml(browserName(c.req.header("user-agent")))}">` +
        `<input type="hidden" name="response"><input type="hidden" name="code">` +
        `<button class="primary" disabled>Add a passkey</button></form>` +
        status,
      [],
      PASSKEY_SCRIPT_PATH,
    );
  });

  app.post(PASSKEY_NEW_OPTIONS_PATH, async (c) => {
    c.header("cache-control", "no-store");
    // A page of ours always says where it is; the guard has checked that it is this server.
    if (c.req.header("origin") === undefined) return c.json({ error: "Ask from the passkey page." }, 403);
    const address = clientAddressOf(c);
    if (failures.exceeded(address)) return c.json({ error: "Too many tries. Wait a minute." }, 429);
    const input = z
      .object({ code: z.string().max(200).default(""), returnTo: z.string().optional() })
      .safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: "Ask from the passkey page." }, 400);
    const { code, returnTo } = input.data;
    const signedIn = await adds(c);
    const moving = refusal?.(!signedIn && code ? "setup" : "other") ?? null;
    if (moving) return c.json({ error: moving }, 409);
    if (!signedIn) {
      if (!code) {
        const error = (await browserOf(c)) ? CANT_MANAGE : "Sign in first, or open the setup link the server printed.";
        return c.json({ error }, 403);
      }
      if (!passkeys.setupCodeLive(code)) {
        failures.failed(address);
        return c.json(
          { error: `This setup link is used, expired or not this board's. Run ${SETUP_COMMAND} for a new one.` },
          403,
        );
      }
    }
    // The challenge is kept like a sign-in's, in a cookie of its own, so the answer has to come back to this browser.
    const challenge = random();
    await setAddingPasskeyCookie(c, signIn.cookieSecret, {
      state: random(),
      codeVerifier: challenge,
      returnTo: safeReturnTo(returnTo, origin()),
    });
    return c.json(await passkeys.registrationOptions({ origin: origin(), challenge, userName: `${BRAND.name} owner` }));
  });

  app.post(PASSKEY_NEW_PATH, async (c) => {
    const address = clientAddressOf(c);
    if (failures.exceeded(address)) return tooMany(c);
    const pending = await takeAddingPasskeyCookie(c, signIn.cookieSecret);
    const form = await c.req.parseBody();
    const again = `<a class="button primary" href="${PASSKEY_NEW_PATH}">Start again</a>`;
    if (!pending) {
      return page(c, 400, "Start again", "Adding the passkey took too long or began in another tab.", again);
    }
    const signedIn = await adds(c);
    const code = typeof form.code === "string" ? form.code : "";
    const moving = refusal?.(!signedIn && code ? "setup" : "other") ?? null;
    if (moving) return page(c, 403, "No passkey added", moving);
    if (!signedIn && !code) {
      return (await browserOf(c))
        ? page(c, 403, "No passkey added", `${CANT_MANAGE}.`)
        : page(c, 403, "Sign in first", "Only the owner adds a passkey, signed in or with a setup link.");
    }
    const response = answerOf(form.response);
    if (!response) return page(c, 400, "No passkey added", "The browser didn't send a new passkey.", again);
    const name =
      (typeof form.name === "string" ? form.name.trim().slice(0, MAX_NAME) : "") ||
      browserName(c.req.header("user-agent"));
    let passkey;
    try {
      passkey = await passkeys.register(
        response as RegistrationResponseJSON,
        { origin: origin(), challenge: pending.codeVerifier },
        name,
        signedIn ? {} : { setupCode: code },
      );
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      if (!signedIn) failures.failed(address);
      logInfo(console, "sign-in", `refused a new passkey: ${error.message}`);
      return page(c, 400, "No passkey added", `${error.message}.`, signedIn ? again : "");
    }
    logInfo(console, "sign-in", `the owner added the passkey “${passkey.name}”`);
    c.header("cache-control", "no-store");
    if (signedIn) return c.redirect(`${origin()}${pending.returnTo}`, 303);
    // With a setup link, this browser is the owner's from now on: it signs in with the passkey it just made. The link took
    // a shell on Cortex's own computer, which could give any device the permission.
    return flow.finish(c, { passkey: passkey.id }, { returnTo: "/" }, { canManage: true });
  });
}
