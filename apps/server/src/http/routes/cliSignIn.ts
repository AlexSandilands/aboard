import {
  BRAND,
  CLI_SIGN_IN_CODE_PATH,
  CLI_SIGN_IN_PATH,
  CLI_SIGN_IN_TOKEN_PATH,
  CliCodeInput,
  type CliCode,
  CliKeyInput,
  type CliKeyReply,
  CliSignInRequest,
  escapeHtml,
  SIGN_IN_PAGE_PATH,
} from "@repo/contracts";
import type { Context, Hono } from "hono";
import { ago } from "../../commands/text.ts";
import { logInfo } from "../../integrations/util.ts";
import type { CliSignIns, TypedCode } from "../../services/access/cliSignIn.ts";
import type { DevicesService } from "../../services/access/devices.ts";
import type { FailureLimit } from "../../services/access/failureLimit.ts";
import { clientAddressOf } from "../caller.ts";
import { page } from "../pages.ts";
import type { SignInFlow } from "./auth.ts";

/** The forms post here, which answers with a redirect to the command line on the owner's computer. */
const FORM_TO = ["http://127.0.0.1:*"];

/** What the owner lets in, said the same on both pages. */
const WHAT_IT_GETS =
  "It gets a key of its own, which only runs commands. What can't be undone still asks you on the board. You can end the key any time in Settings, under Sign-in & devices.";

const answerUrl = (request: CliSignInRequest, answer: { code: string } | { error: "cancelled" }): string =>
  `http://127.0.0.1:${request.port}/?${new URLSearchParams({ state: request.state, ...answer }).toString()}`;

const hidden = (fields: Record<string, string | number>) =>
  Object.entries(fields)
    .map(([name, value]) => `<input type="hidden" name="${name}" value="${escapeHtml(String(value))}">`)
    .join("");

/** One form for each answer, so that Enter gives none. */
const answers = (path: string, fields: Record<string, string | number>, allow: string) =>
  `<form method="post" action="${path}">${hidden(fields)}` +
  `<button class="primary" name="decision" value="allow">${escapeHtml(allow)}</button></form>` +
  `<form method="post" action="${path}">${hidden(fields)}<button name="decision" value="cancel">Cancel</button></form>`;

/**
 * Signing a computer's command line in (docs/features/cli.md#signing-in, ADR 0061). The guard lets these through without a
 * credential, so each checks what it is given. The yes is a browser's that can manage Cortex, as adding any device is.
 */
export function registerCliSignIn(
  app: Hono,
  {
    flow: { browserOf, origin },
    devices,
    failures,
    signIns,
    refusal,
  }: {
    flow: Pick<SignInFlow, "browserOf" | "origin">;
    devices: Pick<DevicesService, "add">;
    failures: FailureLimit;
    signIns: CliSignIns;
    /** Why no device is added now: the server moves away, or moved. */
    refusal?: () => string | null;
  },
): void {
  const startAgain = (c: Context) =>
    page(
      c,
      400,
      "This link isn't right",
      `The ${BRAND.name} command line makes this link when you sign in with it. Start again there.`,
    );

  /** The page for a browser that can't let anything in, or null for one that can. `back` is where it was. */
  const notFromHere = async (c: Context, back: string): Promise<Response | null> => {
    const browser = await browserOf(c);
    c.header("cache-control", "no-store");
    if (!browser) {
      return c.redirect(`${origin()}${SIGN_IN_PAGE_PATH}?${new URLSearchParams({ returnTo: back }).toString()}`, 303);
    }
    const refused = refusal?.() ?? null;
    if (refused) return page(c, 409, "Not now", refused);
    if (browser.canManage) return null;
    return page(
      c,
      403,
      "This device can't manage Cortex",
      "Only one that can lets a command line in. Ask for it in Settings here, allow it on a device that can, then try again. Or open this address in a browser that can.",
      `<a class="button primary" href="/settings/cortex">Open Settings</a><a class="button" href="${escapeHtml(back)}">Try again</a>`,
    );
  };

  app.get(CLI_SIGN_IN_PATH, async (c) => {
    const request = CliSignInRequest.safeParse(c.req.query());
    if (!request.success) return startAgain(c);
    const back = `${CLI_SIGN_IN_PATH}?${new URLSearchParams(c.req.query()).toString()}`;
    const refused = await notFromHere(c, back);
    if (refused) return refused;
    return page(
      c,
      200,
      "Let the command line on this computer sign in?",
      `${WHAT_IT_GETS} Say yes only if you just ran a sign-in command here.`,
      `<ul><li>This computer: <strong>${escapeHtml(request.data.computer)}</strong></li></ul>` +
        answers(CLI_SIGN_IN_PATH, request.data, "Let it sign in"),
      FORM_TO,
    );
  });

  app.post(CLI_SIGN_IN_PATH, async (c) => {
    const form = await c.req.parseBody();
    const request = CliSignInRequest.safeParse(form);
    if (!request.success) return startAgain(c);
    c.header("cache-control", "no-store");
    if (form.decision !== "allow") return c.redirect(answerUrl(request.data, { error: "cancelled" }), 303);
    const back = `${CLI_SIGN_IN_PATH}?${new URLSearchParams(hiddenFields(request.data)).toString()}`;
    const refused = await notFromHere(c, back);
    if (refused) return refused;
    const { challenge, computer } = request.data;
    return c.redirect(answerUrl(request.data, { code: signIns.issue({ challenge, computer }) }), 303);
  });

  const codeForm = (c: Context, status: 200 | 400 | 429, title: string, text: string) =>
    page(
      c,
      status,
      title,
      text,
      `<form method="post" action="${CLI_SIGN_IN_CODE_PATH}"><label for="code">Code</label>` +
        `<input id="code" name="code" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="20" placeholder="XXXX-XXXX" required autofocus>` +
        `<button class="primary">Continue</button></form>`,
    );

  // The code is never taken from the address: a link somebody sends mustn't have it filled in already.
  app.get(CLI_SIGN_IN_CODE_PATH, async (c) => {
    const refused = await notFromHere(c, CLI_SIGN_IN_CODE_PATH);
    return (
      refused ??
      codeForm(
        c,
        200,
        "Sign in a command line",
        "Type the code it shows. Do this only for a sign-in you started yourself, just now.",
      )
    );
  });

  const whichComputer = (c: Context, { code, computer, address, askedAt }: TypedCode) =>
    page(
      c,
      200,
      `Let “${computer}” sign in?`,
      WHAT_IT_GETS,
      `<ul><li>Calls itself <strong>${escapeHtml(computer)}</strong><span class="tag">not checked</span></li>` +
        `<li>Asked from <strong>${escapeHtml(address ?? "an unknown address")}</strong>, ${ago(askedAt)}</li>` +
        `<li>Code <strong>${escapeHtml(code)}</strong></li></ul>` +
        `<p class="note">If somebody sent you this code, press Cancel. It would let their computer in.</p>` +
        answers(CLI_SIGN_IN_CODE_PATH, { code }, "Let it sign in"),
    );

  app.post(CLI_SIGN_IN_CODE_PATH, async (c) => {
    c.header("cache-control", "no-store");
    // A browser sends an Origin with every form, which the guard has checked. A command line sends none.
    if (c.req.header("origin") === undefined) return askForCode(c);
    // The form first: whether this browser may is asked once the whole request is here.
    const { code, decision } = (await c.req.parseBody().catch(() => ({}))) as Record<string, unknown>;
    const refused = await notFromHere(c, CLI_SIGN_IN_CODE_PATH);
    if (refused) return refused;
    const address = clientAddressOf(c);
    if (failures.exceeded(address)) return codeForm(c, 429, "Too many tries", "Wait a minute, then type it again.");
    const typed = typeof code === "string" ? signIns.typed(code) : null;
    if (!typed) {
      failures.failed(address);
      return codeForm(c, 400, "That code isn't right", "It may be mistyped, used or older than ten minutes.");
    }
    if (decision === undefined) return whichComputer(c, typed);
    const yes = decision === "allow";
    signIns.answer(typed.code, yes);
    return yes
      ? page(c, 200, `“${typed.computer}” is signed in`, "Go on there. You can close this page.")
      : page(c, 200, "Not signed in", `“${typed.computer}” got nothing. You can close this page.`);
  });

  async function askForCode(c: Context): Promise<Response> {
    const address = clientAddressOf(c);
    if (failures.exceeded(address)) return c.json({ error: "Too many tries. Wait a minute." }, 429);
    // Counted like a failure, as anybody can ask: ten a minute are plenty.
    failures.failed(address);
    const input = CliCodeInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: "That isn't a sign-in" }, 400);
    const asked = signIns.ask({ ...input.data, address });
    if (!asked) return c.json({ error: "Too many sign-ins wait for their code. Try again in ten minutes." }, 429);
    return c.json({ ...asked, url: `${origin()}${CLI_SIGN_IN_CODE_PATH}` } satisfies CliCode);
  }

  app.post(CLI_SIGN_IN_TOKEN_PATH, async (c) => {
    c.header("cache-control", "no-store");
    const address = clientAddressOf(c);
    const input = CliKeyInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: "That isn't a sign-in" }, 400);
    // Before the code is used, which stays good for when this passes. Whoever asks hasn't shown who they are yet, so the
    // reason, with its address, is only on the pages.
    if (refusal?.()) {
      const why = "Cortex lets no new device in now, as it is moving or has moved. The board says where";
      return c.json({ state: "refused", why } satisfies CliKeyReply);
    }
    const { secret, code } = input.data;
    let computer: string;
    if (code !== undefined) {
      if (failures.exceeded(address)) return c.json({ error: "Too many tries. Wait a minute." }, 429);
      const redeemed = signIns.redeem(code, secret);
      if (!redeemed) {
        failures.failed(address);
        return c.json({ state: "refused", why: "That code is used or too old" } satisfies CliKeyReply);
      }
      ({ computer } = redeemed);
    } else {
      const outcome = signIns.outcome(secret);
      if (outcome.state === "waiting") return c.json({ state: "waiting" } satisfies CliKeyReply);
      if (outcome.state !== "yes") {
        const why =
          outcome.state === "refused" ? "It was refused on the board's page" : "Nobody typed the code in time";
        return c.json({ state: "refused", why } satisfies CliKeyReply);
      }
      ({ computer } = outcome);
    }
    const { device, token } = devices.add({ kind: "cli", name: computer });
    logInfo(console, "sign-in", `a command line signed in (${device.name})`);
    return c.json({
      state: "signed-in",
      key: token,
      device: { id: device.id, name: device.name },
      server: origin(),
    } satisfies CliKeyReply);
  });
}

const hiddenFields = (request: CliSignInRequest): Record<string, string> =>
  Object.fromEntries(Object.entries(request).map(([name, value]) => [name, String(value)]));
