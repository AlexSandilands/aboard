import type { DesktopSignInStatus } from "@repo/contracts";

// The app's own pages, shown in the window in place of a board it can't show (docs/features/desktop.md#the-apps-own-pages).
// They run no script: each button is a link to `SHELL_ACTION_ORIGIN`, which the window never loads. main.ts catches the
// navigation and acts, only while one of these pages is on screen.

/** A reserved name (RFC 2606): nothing answers there, so a link to it can only ever be one of these buttons. */
export const SHELL_ACTION_ORIGIN = "https://app.invalid";

export const SHELL_ACTIONS = [
  "retry",
  "show-local",
  "show-cortex",
  "sign-in",
  "cancel-sign-in",
  "restart-server",
  "open-logs",
] as const;
export type ShellAction = (typeof SHELL_ACTIONS)[number];

/** The action a navigation asks for, or null when it isn't one of the buttons. */
export function shellActionOf(url: string): ShellAction | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.origin !== SHELL_ACTION_ORIGIN) return null;
  const action = parsed.pathname.slice(1);
  return SHELL_ACTIONS.find((known) => known === action) ?? null;
}

export type ShellPage =
  /** Cortex didn't answer, or isn't a Cortex any more. */
  | { kind: "unreachable"; cortexUrl: string; error: string | null }
  /** Cortex wants the app to sign in; `status` is how signing in through the browser goes. */
  | { kind: "sign-in"; cortexUrl: string; status: DesktopSignInStatus | "signed-out"; error: string | null }
  /** This computer's board was chosen, and its server isn't running. */
  | { kind: "local-stopped"; error: string | null; canRestart: boolean; hasCortex: boolean };

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

interface Button {
  action: ShellAction;
  label: string;
  primary?: boolean;
}

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/** What a page says and offers. Exported for its tests. */
export function shellPageContent(page: ShellPage): {
  title: string;
  text: string;
  detail: string | null;
  buttons: Button[];
} {
  const toLocal: Button = { action: "show-local", label: "Switch to this computer" };
  switch (page.kind) {
    case "unreachable":
      return {
        title: "Can't reach Cortex",
        text: `${hostOf(page.cortexUrl)} didn't answer. Nothing of the board is kept on this computer, so it opens once Cortex answers again.`,
        detail: page.error,
        buttons: [{ action: "retry", label: "Try again", primary: true }, toLocal],
      };
    case "local-stopped":
      return {
        title: "This computer's server isn't running",
        text: "Its boards open once the server starts. The log folder has what it wrote.",
        detail: page.error,
        buttons: [
          ...(page.canRestart ? [{ action: "restart-server", label: "Start it again", primary: true } as Button] : []),
          ...(page.hasCortex ? [{ action: "show-cortex", label: "Switch to Cortex" } as Button] : []),
          { action: "open-logs", label: "Open log folder" },
        ],
      };
    case "sign-in":
      return signInContent(page, toLocal);
  }
}

function signInContent(
  page: Extract<ShellPage, { kind: "sign-in" }>,
  toLocal: Button,
): ReturnType<typeof shellPageContent> {
  const host = hostOf(page.cortexUrl);
  const signIn = (label: string): Button => ({ action: "sign-in", label, primary: true });
  switch (page.status) {
    case "waiting":
      return {
        title: "Continue in your browser",
        text: `Your browser is open at ${host}. Sign in there if it asks, then let the app sign in. This page moves on by itself.`,
        detail: null,
        buttons: [
          { action: "sign-in", label: "Open the browser again" },
          { action: "cancel-sign-in", label: "Cancel" },
        ],
      };
    case "cancelled":
      return {
        title: "Sign-in cancelled",
        text: "The app isn't signed in to Cortex. Sign in again whenever you like.",
        detail: null,
        buttons: [signIn("Sign in again"), toLocal],
      };
    case "expired":
      return {
        title: "The sign-in took too long",
        text: "The browser didn't answer in time. Start again, and finish in the browser within ten minutes.",
        detail: null,
        buttons: [signIn("Sign in again"), toLocal],
      };
    case "failed":
      return {
        title: "Couldn't sign in",
        text: `The app couldn't sign in to ${host}.`,
        detail: page.error,
        buttons: [signIn("Try again"), toLocal],
      };
    case "signed-out":
      return {
        title: "Signed out of Cortex",
        text: "The app's session on Cortex ended or was revoked. Sign in again to open its boards.",
        detail: null,
        buttons: [signIn("Sign in"), toLocal],
      };
    case "idle":
      return {
        title: "Sign in to Cortex",
        text: `The app signs in to ${host} through your browser, where your passkey works. It asks you there to let the app in.`,
        detail: null,
        buttons: [signIn("Sign in with your browser"), toLocal],
      };
  }
}

/** A whole page, as a `data:` URL the window loads. Its look follows the shell's light or dark theme. */
export function shellPageUrl(page: ShellPage, productName: string): string {
  const { title, text, detail, buttons } = shellPageContent(page);
  const actions = buttons
    .map(
      ({ action, label, primary }) =>
        `<a class="button${primary ? " primary" : ""}" href="${SHELL_ACTION_ORIGIN}/${action}">${escapeHtml(label)}</a>`,
    )
    .join("");
  const waiting = page.kind === "sign-in" && page.status === "waiting";
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(`${title} · ${productName}`)}</title>
<style>
:root{color-scheme:light dark}
body{margin:0;min-height:100vh;display:grid;place-items:center;font:15px/1.5 system-ui,sans-serif;background:light-dark(#f6f6f7,#161618);color:light-dark(#1c1c1f,#ececee)}
header{position:fixed;inset:0 0 auto 0;height:40px;-webkit-app-region:drag}
main{box-sizing:border-box;width:min(26rem,calc(100vw - 2rem));padding:1.75rem;border-radius:.75rem;background:light-dark(#fff,#202023);border:1px solid light-dark(#e2e2e5,#323236)}
h1{margin:0 0 .5rem;font-size:1.15rem;display:flex;align-items:center;gap:.6rem}
p{margin:0 0 1.25rem;color:light-dark(#5c5c63,#a5a5ad)}
pre{margin:0 0 1.25rem;padding:.6rem .75rem;border-radius:.5rem;background:light-dark(#f1f1f3,#18181b);font:12px/1.45 ui-monospace,monospace;white-space:pre-wrap;word-break:break-word;max-height:10rem;overflow:auto}
a.button{display:block;box-sizing:border-box;width:100%;margin:0 0 .5rem;padding:.55rem 1rem;border-radius:.5rem;border:1px solid light-dark(#d4d4d8,#3d3d42);color:inherit;text-align:center;text-decoration:none}
a.button:hover{background:light-dark(#f4f4f5,#27272a)}
a.primary,a.primary:hover{background:light-dark(#1c1c1f,#ececee);color:light-dark(#fff,#161618);border-color:transparent}
:focus-visible{outline:2px solid #4c8dff;outline-offset:2px}
.spinner{width:1rem;height:1rem;border-radius:50%;border:2px solid light-dark(#d4d4d8,#3d3d42);border-top-color:light-dark(#1c1c1f,#ececee);animation:spin 1s linear infinite}
@keyframes spin{to{transform:rotate(1turn)}}
@media (prefers-reduced-motion:reduce){.spinner{animation:none}}
</style></head><body><header></header><main>
<h1>${waiting ? '<span class="spinner" aria-hidden="true"></span>' : ""}${escapeHtml(title)}</h1>
<p>${escapeHtml(text)}</p>${detail ? `<pre>${escapeHtml(detail)}</pre>` : ""}${actions}</main></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}
