import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  APP_SIGN_IN_PATH,
  APP_SIGN_IN_TOKEN_PATH,
  AppSignInSession,
  type AppSignInExchange,
  type AppSignInRequest,
} from "@repo/contracts";
import type { ServerFetch } from "./boardServers.ts";

// Signing the app in to Cortex through the browser (ADR 0036, docs/features/desktop.md#signing-in-to-cortex). The app
// keeps a secret, sends its hash, and listens on 127.0.0.1 for the browser to bring back a code; the code and the
// secret together are traded for a session. The browser's own sign-in, passkey included, is never in the app's window.

/** How long the owner has in the browser: a passkey, or a code by email when it is gone. */
export const SIGN_IN_WAIT_MS = 10 * 60 * 1000;

export type SignInOutcome =
  | { status: "signed-in"; session: AppSignInSession }
  | { status: "cancelled" }
  | { status: "expired" }
  | { status: "failed"; error: string };

export interface BrowserSignIn {
  /** The page the browser was opened at, to open again. */
  url: string;
  /** Settles once, with how it went. */
  done: Promise<SignInOutcome>;
  /** Stops listening; `done` settles as cancelled. */
  cancel(): void;
}

export interface SignInDeps {
  cortexUrl: string;
  /** What the session is named after: this computer's name. */
  computer: string;
  /** This computer's runner's instance id, so Cortex can show the app on that machine's page; null while there is none. */
  runner: string | null;
  appName: string;
  openBrowser(url: string): void;
  /** Reaches Cortex, outside the window: the app has no cookie yet. */
  fetch: ServerFetch;
  waitMs?: number;
}

const random = () => randomBytes(32).toString("base64url");

const same = (a: string, b: string): boolean => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
};

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** What the browser shows once it has brought the answer back: the app does the rest. */
function answerPage(response: ServerResponse, status: number, title: string, text: string): void {
  response.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
  });
  response.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;font:15px/1.5 system-ui,sans-serif}
main{width:min(24rem,calc(100vw - 2rem))}h1{font-size:1.15rem;margin:0 0 .5rem}p{margin:0;opacity:.75}</style></head>
<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p></main></body></html>`);
}

/** Starts signing in: listens, then opens the browser at Cortex's question. Throws when it can't listen. */
export async function signInThroughBrowser(deps: SignInDeps): Promise<BrowserSignIn> {
  const secret = random();
  const state = random();
  const challenge = createHash("sha256").update(secret).digest("base64url");
  let settle!: (outcome: SignInOutcome) => void;
  const done = new Promise<SignInOutcome>((resolve) => (settle = resolve));
  let settled = false;
  /** A code is being traded: a second answer (a reload, a second tab) gets no trade of its own. */
  let trading = false;

  const server = createServer((request, response) => void answer(request, response));
  const finish = (outcome: SignInOutcome) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    server.close();
    // A browser keeps the connection open; it has had its answer.
    server.closeAllConnections();
    settle(outcome);
  };

  async function answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const answered = url.searchParams.get("state");
    // Anything else on the port, a favicon or a page that guessed it, is no answer to this sign-in.
    if (request.method !== "GET" || url.pathname !== "/" || !answered || !same(answered, state) || settled) {
      response.writeHead(404).end();
      return;
    }
    if (url.searchParams.get("error") === "cancelled") {
      answerPage(response, 200, "Sign-in cancelled", `${deps.appName} isn't signed in. You can close this tab.`);
      finish({ status: "cancelled" });
      return;
    }
    const code = url.searchParams.get("code");
    if (!code) {
      response.writeHead(400).end();
      return;
    }
    if (trading) {
      answerPage(
        response,
        409,
        "Signing in already",
        `${deps.appName} is signing in from another tab. You can close this one.`,
      );
      return;
    }
    trading = true;
    const outcome = await exchange(code);
    if (outcome.status === "signed-in") {
      answerPage(
        response,
        200,
        "Signed in",
        `Go back to ${deps.appName}: it opens the board by itself. You can close this tab.`,
      );
    } else {
      answerPage(response, 502, "Couldn't sign in", `${deps.appName} says why. You can close this tab.`);
    }
    finish(outcome);
  }

  async function exchange(code: string): Promise<SignInOutcome> {
    try {
      const response = await deps.fetch(`${deps.cortexUrl}${APP_SIGN_IN_TOKEN_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, secret } satisfies AppSignInExchange),
        signal: AbortSignal.timeout(15_000),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        const said = (body as { error?: unknown } | null)?.error;
        return { status: "failed", error: typeof said === "string" ? said : `The server answered ${response.status}.` };
      }
      const session = AppSignInSession.safeParse(body);
      return session.success
        ? { status: "signed-in", session: session.data }
        : { status: "failed", error: "The server's answer wasn't a session." };
    } catch (error) {
      return {
        status: "failed",
        error: `The server didn't answer (${error instanceof Error ? error.message : String(error)}).`,
      };
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const timer = setTimeout(() => finish({ status: "expired" }), deps.waitMs ?? SIGN_IN_WAIT_MS);
  const query: Record<Exclude<keyof AppSignInRequest, "runner">, string> = {
    challenge,
    port: String(port),
    state,
    computer: deps.computer.slice(0, 60) || "this computer",
  };
  const url = `${deps.cortexUrl}${APP_SIGN_IN_PATH}?${new URLSearchParams({ ...query, ...(deps.runner ? { runner: deps.runner } : {}) }).toString()}`;
  deps.openBrowser(url);
  return { url, done, cancel: () => finish({ status: "cancelled" }) };
}
