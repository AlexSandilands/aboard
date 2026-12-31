import {
  AUTHORIZATION_SERVER_PATH,
  AUTHORIZE_PATH,
  BRAND,
  CONNECT_CONFIRM_PATH,
  PROTECTED_RESOURCE_PATH,
  REGISTER_PATH,
  SIGN_IN_PATH,
  TOKEN_PATH,
  escapeHtml,
} from "@repo/contracts";
import type { Context, Hono } from "hono";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import {
  ClientRefused,
  appName,
  isMetadataUrl,
  redirectMatches,
  redirectUriAllowed,
  type ClientMetadataReader,
} from "../../integrations/signIn/clientMetadata.ts";
import { messageOf } from "../../integrations/util.ts";
import { scrub } from "../../logging.ts";
import { OAuthError, TooManyClientsError, type ConnectorAccess } from "../../services/access/connectorAccess.ts";
import { createFailureLimit, type FailureLimit } from "../../services/access/failureLimit.ts";
import { publicOrigin, type SignInConfig } from "../../signInConfig.ts";
import {
  clearConnectingCookie,
  readConnectingCookie,
  setConnectingCookie,
  useConnecting,
  type Connecting,
} from "../authCookies.ts";
import { clientAddressOf } from "../caller.ts";
import type { SignInFlow, StartSignIn } from "./auth.ts";
import { page } from "../pages.ts";
import { RESOURCE_PATH } from "../connectPaths.ts";

// How an assistant app connects to a cloud server by signing in (docs/features/cortex.md#connecting-an-app, ADR 0035).
// The server is its own authorization server for `/mcp`: the app finds it from the metadata, sends the owner's browser
// to sign in and allow it, and trades the code for keys of its own. The guard lets these paths through without a
// credential (publicGuard.ts), so each checks what it is given.

const CODE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const MAX_STATE = 1024;

const RegisterInput = z.object({
  redirect_uris: z.array(z.string()).min(1).max(10),
  client_name: z.string().max(200).optional(),
});

export interface ConnectRoutesDeps {
  port: number;
  signIn: SignInConfig;
  access: ConnectorAccess;
  startSignIn: StartSignIn;
  /** The browser signed in to Cortex itself, beside the sign-in for the app; null for none. */
  browserOf: SignInFlow["browserOf"];
  /** Tries one address may make, shared with signing in. */
  failures: FailureLimit;
  readMetadata: ClientMetadataReader;
  /** A board's name by its id; null for one there isn't, or on a server of one board. */
  boardName: (id: string) => string | null;
}

/**
 * What a stranger can have this server do even when it goes well, counted apart from wrong codes and tokens: each
 * registration, and each metadata document fetched. One set for each count of those (so shared by a server's boards as
 * that is). An app maker's servers register for all its users from a few addresses, and that mustn't use up what lets
 * the owner's own app renew its access from the same address.
 */
interface StrangerLimits {
  registrations: FailureLimit;
  fetches: FailureLimit;
}
const strangerLimits = new WeakMap<FailureLimit, StrangerLimits>();
const strangerLimitsFor = (failures: FailureLimit): StrangerLimits => {
  let limits = strangerLimits.get(failures);
  if (!limits) {
    limits = { registrations: createFailureLimit(() => new Date()), fetches: createFailureLimit(() => new Date()) };
    strangerLimits.set(failures, limits);
  }
  return limits;
};

export function registerConnectRoutes(
  app: Hono,
  { port, signIn, access, startSignIn, browserOf, failures, readMetadata, boardName }: ConnectRoutesDeps,
): void {
  const origin = () => publicOrigin(signIn, port);

  const json = (c: Context, body: object, status: 200 | 201 | 400 | 401 | 404 | 429 = 200) => {
    c.header("cache-control", "no-store");
    return c.json(body, status);
  };
  const oauthError = (c: Context, error: string, description: string, status: 400 | 401 | 429 = 400) =>
    json(c, { error, error_description: description }, status);

  const resourceMetadata = (c: Context, path: string) =>
    json(c, {
      resource: `${origin()}${path}`,
      authorization_servers: [origin()],
      bearer_methods_supported: ["header"],
      resource_name: BRAND.name,
    });
  // The root's is the server's `/mcp`: an app that looks there before it looks beside the path finds the same one.
  app.get(PROTECTED_RESOURCE_PATH, (c) => resourceMetadata(c, "/mcp"));
  app.get(`${PROTECTED_RESOURCE_PATH}/*`, (c) => {
    const path = c.req.path.slice(PROTECTED_RESOURCE_PATH.length);
    return RESOURCE_PATH.test(path) ? resourceMetadata(c, path) : json(c, { error: "not_found" }, 404);
  });

  app.get(AUTHORIZATION_SERVER_PATH, (c) =>
    json(c, {
      issuer: origin(),
      authorization_endpoint: `${origin()}${AUTHORIZE_PATH}`,
      token_endpoint: `${origin()}${TOKEN_PATH}`,
      registration_endpoint: `${origin()}${REGISTER_PATH}`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    }),
  );

  /** Sends the browser back to the app, with `iss` on every answer as RFC 9207 asks. */
  const backToApp = (c: Context, redirectUri: string, state: string | null, params: Record<string, string>) => {
    const url = new URL(redirectUri);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    if (state !== null) url.searchParams.set("state", state);
    url.searchParams.set("iss", origin());
    c.header("cache-control", "no-store");
    return c.redirect(url.href, 303);
  };

  /** A page for the owner when the app can't be sent back to: what it asked for can't be trusted with a code. */
  const cantConnect = (c: Context, why: string, status: 400 | 429 | 502 = 400) =>
    page(c, status, "Can't connect this app", why);

  const { registrations, fetches } = strangerLimitsFor(failures);

  app.get(AUTHORIZE_PATH, async (c) => {
    const query = c.req.query();
    const address = clientAddressOf(c);
    if (failures.exceeded(address)) return cantConnect(c, "Too many tries. Wait a minute, then try again.", 429);
    const clientId = query.client_id ?? "";
    let client: { name: string; redirectUris: string[] };
    if (isMetadataUrl(clientId)) {
      // Each fetch is a request anyone can make this server send, so each counts, however it went. Counted before
      // waiting, so tries made at once can't all get past the limit.
      if (fetches.exceeded(address)) return cantConnect(c, "Too many tries. Wait a minute, then try again.", 429);
      fetches.failed(address);
      try {
        client = await readMetadata(clientId);
      } catch (error) {
        failures.failed(address);
        if (error instanceof ClientRefused) return cantConnect(c, `The app's details can't be used. ${error.message}`);
        console.warn(scrub(`[connect] couldn't read an app's metadata document: ${messageOf(error)}`));
        return cantConnect(c, "The app's details couldn't be read. Try again, or connect it again from the app.", 502);
      }
    } else {
      const registered = clientId ? access.registered(clientId) : null;
      if (!registered) {
        failures.failed(address);
        return cantConnect(
          c,
          "This app isn't registered here, or its registration has lapsed. Add it again in the app.",
        );
      }
      client = registered;
    }
    const redirectUri = query.redirect_uri ?? (client.redirectUris.length === 1 ? client.redirectUris[0]! : "");
    if (!redirectMatches(client.redirectUris, redirectUri) || !redirectUriAllowed(redirectUri)) {
      failures.failed(address);
      return cantConnect(c, "The app asked to send you back to an address it didn't register.");
    }
    // From here the app can be told what was wrong: it is the one it says it is, at an address it registered.
    const state = query.state ?? null;
    const back = (error: string, description: string) =>
      backToApp(c, redirectUri, state, { error, error_description: description });
    if (state !== null && state.length > MAX_STATE) return back("invalid_request", "state is too long.");
    if (query.response_type !== "code") return back("unsupported_response_type", "Only code is offered.");
    if (query.code_challenge_method !== "S256" || !CODE_CHALLENGE.test(query.code_challenge ?? "")) {
      return back("invalid_request", "PKCE with S256 is required.");
    }
    const resource = query.resource ?? `${origin()}/mcp`;
    if (!resource.startsWith(origin()) || !RESOURCE_PATH.test(resource.slice(origin().length))) {
      return back("invalid_target", `This server's resource is ${origin()}/mcp.`);
    }
    const nonce = randomBytes(24).toString("base64url");
    await setConnectingCookie(c, signIn.cookieSecret, {
      nonce,
      clientId,
      clientName: appName(client.name, clientId),
      redirectUri,
      state,
      codeChallenge: query.code_challenge!,
      resource,
      signedIn: false,
    });
    // Every time, with the passkey: whoever holds this browser now has to be the owner.
    return startSignIn(c, { returnTo: "/", connect: nonce });
  });

  const startAgain = (c: Context) =>
    page(c, 400, "Start again from the app", "This connection took too long, or began in another browser or tab.");

  /**
   * An app that connects acts for the owner until it is disconnected, so only a browser that can manage Cortex lets one in
   * (ADR 0051). Signing in for the app signed this browser in to nothing: it has to be signed in to Cortex itself.
   */
  const notFromHere = async (c: Context): Promise<Response | null> => {
    const browser = await browserOf(c);
    if (browser?.canManage) return null;
    c.header("cache-control", "no-store");
    const link = (href: string, label: string, kind = "") =>
      `<a class="button ${kind}" href="${escapeHtml(href)}">${label}</a>`;
    if (!browser) {
      const back = new URLSearchParams({ returnTo: CONNECT_CONFIRM_PATH }).toString();
      return page(
        c,
        403,
        "Sign in here first",
        `Only a browser that can manage Cortex connects an app, and this one isn't signed in to ${BRAND.name}.`,
        link(`${SIGN_IN_PATH}?${back}`, "Sign in", "primary"),
      );
    }
    return page(
      c,
      403,
      "This device can't manage Cortex",
      "Only one that can connects an app. Ask for it in Settings here, allow it on a device that can, then try again within ten minutes. Or connect the app from a browser that can.",
      link("/settings/cortex", "Open Settings", "primary") + link(CONNECT_CONFIRM_PATH, "Try again"),
    );
  };

  app.get(CONNECT_CONFIRM_PATH, async (c) => {
    const connecting = await readConnectingCookie(c, signIn.cookieSecret);
    if (!connecting?.signedIn) return startAgain(c);
    const refused = await notFromHere(c);
    if (refused) return refused;
    return confirmPage(c, connecting, reachOf(connecting.resource, boardName));
  });

  app.post(CONNECT_CONFIRM_PATH, async (c) => {
    // The guard refuses another site's Origin; a form of ours always sends one.
    if (c.req.header("origin") !== origin()) return startAgain(c);
    // The form first: the cookie is read, and its answer taken, once the whole request is here.
    const form: Record<string, unknown> = await c.req.parseBody().catch(() => ({}));
    const connecting = await readConnectingCookie(c, signIn.cookieSecret);
    // Allow is only for a browser that can manage Cortex now; Cancel takes nothing. Before the cookie's one answer is used.
    const refused = form.decision === "allow" ? await notFromHere(c) : null;
    if (refused) return refused;
    if (!connecting?.signedIn || form.nonce !== connecting.nonce || !useConnecting(connecting)) return startAgain(c);
    clearConnectingCookie(c);
    const { redirectUri, state } = connecting;
    if (form.decision !== "allow") {
      return backToApp(c, redirectUri, state, { error: "access_denied", error_description: "The owner said no." });
    }
    const code = access.issueCode({
      clientId: connecting.clientId,
      clientName: connecting.clientName,
      redirectUri,
      codeChallenge: connecting.codeChallenge,
      resource: connecting.resource,
    });
    return backToApp(c, redirectUri, state, { code });
  });

  app.post(TOKEN_PATH, async (c) => {
    const address = clientAddressOf(c);
    if (failures.exceeded(address)) return oauthError(c, "invalid_request", "Too many tries. Wait a minute.", 429);
    const form = (await c.req.parseBody().catch(() => ({}))) as Record<string, unknown>;
    const field = (name: string): string | null => (typeof form[name] === "string" ? form[name] : null);
    const clientId = field("client_id");
    const resource = field("resource");
    try {
      if (!clientId) throw new OAuthError("invalid_request", "client_id is required.");
      let tokens;
      if (field("grant_type") === "authorization_code") {
        const [code, redirectUri, codeVerifier] = [field("code"), field("redirect_uri"), field("code_verifier")];
        if (!code || !redirectUri || !codeVerifier) {
          throw new OAuthError("invalid_request", "code, redirect_uri and code_verifier are required.");
        }
        tokens = access.exchange({ code, clientId, redirectUri, codeVerifier, resource });
      } else if (field("grant_type") === "refresh_token") {
        const refreshToken = field("refresh_token");
        if (!refreshToken) throw new OAuthError("invalid_request", "refresh_token is required.");
        tokens = access.refresh({ refreshToken, clientId, resource });
      } else {
        throw new OAuthError("unsupported_grant_type", "Only authorization_code and refresh_token are offered.");
      }
      c.header("pragma", "no-cache");
      return json(c, {
        access_token: tokens.accessToken,
        token_type: "Bearer",
        expires_in: tokens.expiresIn,
        refresh_token: tokens.refreshToken,
      });
    } catch (error) {
      if (!(error instanceof OAuthError)) throw error;
      failures.failed(address);
      return oauthError(c, error.error, error.message, error.error === "invalid_client" ? 401 : 400);
    }
  });

  app.post(REGISTER_PATH, async (c) => {
    const address = clientAddressOf(c);
    if (registrations.exceeded(address)) {
      return oauthError(c, "invalid_request", "Too many registrations. Wait a minute.", 429);
    }
    // Each registration counts: a stranger can make them.
    registrations.failed(address);
    const text = await c.req.text().catch(() => "");
    const body: unknown = text.length <= 8192 ? parseJson(text) : null;
    const parsed = RegisterInput.safeParse(body);
    if (!parsed.success) return oauthError(c, "invalid_client_metadata", "redirect_uris is required.");
    const { redirect_uris: redirectUris, client_name: given } = parsed.data;
    if (!redirectUris.every(redirectUriAllowed)) {
      return oauthError(c, "invalid_redirect_uri", "A redirect_uri has to be https, loopback http or an app's scheme.");
    }
    const name = appName(given, new URL(redirectUris[0]!).hostname || "An app");
    try {
      const client = access.register({ name, redirectUris });
      return json(
        c,
        {
          client_id: client.id,
          client_id_issued_at: Math.floor(Date.parse(client.createdAt) / 1000),
          client_name: client.name,
          redirect_uris: client.redirectUris,
          // A public client whatever it asked for: nothing here could keep a secret of its own safer than PKCE does.
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
        },
        201,
      );
    } catch (error) {
      if (!(error instanceof TooManyClientsError)) throw error;
      return oauthError(
        c,
        "invalid_client_metadata",
        "Too many apps are registering right now. Try again in a few minutes.",
        429,
      );
    }
  });
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/** Where the app sends the owner back to, as the owner reads it: the host, and the whole address below it. */
const returnHost = (redirectUri: string): string => {
  const url = new URL(redirectUri);
  return url.host || url.protocol;
};

/** The app's address as a CSP source, which its answer goes to after the post. */
const formSource = (redirectUri: string): string => {
  const url = new URL(redirectUri);
  return url.protocol === "https:" || url.protocol === "http:" ? url.origin : url.protocol;
};

/** What a key for `resource` reaches, as the confirm page says it: the server's `/mcp` every board, a board's one board. */
function reachOf(resource: string, boardName: (id: string) => string | null): string {
  const board = /^\/b\/([a-z0-9]{8})\/mcp$/.exec(new URL(resource).pathname)?.[1];
  if (!board) return "every board on this server";
  const name = boardName(board);
  return name ? `the board ${name}` : `the board at /b/${board}`;
}

/** Whether the app asks for the whole server: at a board's own address it gets that board alone. */
const wholeServer = (resource: string): boolean => !new URL(resource).pathname.startsWith("/b/");

/** The page that asks the owner to allow the app (ADR 0035), every time, once they have signed in. */
function confirmPage(c: Context, connecting: Connecting, reach: string): Response {
  const name = escapeHtml(connecting.clientName);
  const host = escapeHtml(returnHost(connecting.redirectUri));
  const details = [
    `<ul>`,
    `<li><strong>${name}</strong><span class="tag">name given by the app, not checked</span></li>`,
    `<li>Sends you back to <strong>${host}</strong><br><span class="note where">${escapeHtml(connecting.redirectUri)}</span></li>`,
    `<li>It can read and change ${escapeHtml(reach)}: create and edit tasks, approve them, start work on your machines, stop it, switch Sail on for a task and merge pull requests.</li>`,
    ...(wholeServer(connecting.resource)
      ? [
          `<li>It can also back up the server, add a board, pause Sail, change how many agents run and install a new version.</li>`,
        ]
      : []),
    `<li>It stays connected until you revoke it in Settings → Sign-in &amp; devices.</li>`,
    `</ul>`,
    `<p class="note">Connecting a coding agent? Give it a credential from Settings → Sign-in &amp; devices instead: only the assistant you talk to should be able to approve tasks.</p>`,
  ].join("");
  const form = (decision: string, label: string, kind = "") =>
    `<form method="post" action="${CONNECT_CONFIRM_PATH}"><input type="hidden" name="nonce" value="${escapeHtml(connecting.nonce)}">` +
    `<button class="${kind}" name="decision" value="${decision}">${label}</button></form>`;
  return page(
    c,
    200,
    `Connect ${connecting.clientName}?`,
    "Only allow an app you added yourself, just now.",
    details + form("allow", "Allow", "primary") + form("cancel", "Cancel"),
    [formSource(connecting.redirectUri)],
  );
}
