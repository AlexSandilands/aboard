import { BOARDS_SETTINGS_PLACE, type DesktopSignInStatus } from "@repo/contracts";

// The app's own pages, shown in the window in place of a board it can't show (docs/features/desktop.md#the-apps-own-pages).
// They run no script: each button is a link to `SHELL_ACTION_ORIGIN`, which the window never loads. main.ts catches the
// navigation and acts, only while one of these pages is on screen.

/** A reserved name (RFC 2606): nothing answers there, so a link to it can only ever be one of these buttons. */
export const SHELL_ACTION_ORIGIN = "https://app.invalid";

export const SHELL_ACTIONS = [
  "choose-this-computer",
  "choose-cloud",
  "choose-elsewhere",
  "choose-again",
  "connect",
  "keep-board",
  "export-old-boards",
  "show-old-boards-file",
  "open-hosting-guide",
  "retry",
  "show-local",
  "show-cortex",
  "sign-in",
  "cancel-sign-in",
  "restart-server",
  "open-logs",
] as const;
export type ShellAction = (typeof SHELL_ACTIONS)[number];

/** The field of the address form, which submits to `connect` with it in the query. */
const ADDRESS_FIELD = "address";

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

/** The address the form sent, when `url` is its submission; null otherwise. */
export function shellFormAddress(url: string): string | null {
  if (shellActionOf(url) !== "connect") return null;
  return new URL(url).searchParams.get(ADDRESS_FIELD);
}

export type ShellPage =
  /**
   * Cortex didn't answer, or isn't a Cortex any more. `hasLocal`: there is a board on this computer to switch to (the
   * old board role); without one the page offers to choose where the server runs instead.
   */
  | { kind: "unreachable"; cortexUrl: string; error: string | null; hasLocal?: boolean }
  /** Cortex wants the app to sign in; `status` is how signing in through the browser goes. */
  | {
      kind: "sign-in";
      cortexUrl: string;
      status: DesktopSignInStatus | "signed-out";
      error: string | null;
      hasLocal?: boolean;
    }
  /** This computer's board was chosen, and its server isn't running. */
  | { kind: "local-stopped"; error: string | null; canRestart: boolean; hasCortex: boolean }
  /**
   * The first run (docs/features/desktop.md#where-the-server-runs): where the server runs. `oldBoard` is the data dir of a board from
   * before Cortex, which stays as it is; `platform` says whether Cortex here outlives the app.
   */
  | {
      kind: "first-run";
      oldBoard: string | null;
      platform: string;
      /** Shown again from the tray once a choice was made: Back returns to it unchanged. */
      back?: boolean;
      /** Why the last choice changed nothing. */
      refused?: string | null;
    }
  /** The address of a Cortex elsewhere, as typed, and why it wasn't taken; `cloud` came from In the cloud. */
  | { kind: "cortex-address"; cloud: boolean; address: string; error: string | null; checking: boolean }
  /**
   * The old board server's boards written to a file for a Cortex elsewhere (#410): under way, written, or why not.
   * `lines` are what the command said: where the file is, how to import it, the machines to connect again.
   */
  | { kind: "old-boards-export"; status: "writing" | "written" | "failed"; file: string; lines: string }
  /** This computer's Cortex is starting. */
  | { kind: "cortex-starting" }
  /** This computer's Cortex didn't start, or stopped. */
  | { kind: "cortex-stopped"; error: string | null; canRestart: boolean };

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

/** One of the first run's three places, a link with a line under it. */
interface Choice {
  action: ShellAction;
  title: string;
  text: string;
  /** The one chosen unless another is: This computer. */
  recommended?: boolean;
}

/** The address form: where its field's value goes and what it is called. */
interface AddressForm {
  value: string;
  placeholder: string;
  submit: string;
  disabled: boolean;
  /** Why the address wasn't taken, shown under the field. */
  error: string | null;
}

interface PageContent {
  title: string;
  text: string;
  detail: string | null;
  buttons: Button[];
  /** A note in a box of its own above the choices, such as a board from before Cortex. */
  notice?: string | null;
  choices?: Choice[];
  form?: AddressForm;
  /** A spinner beside the title: the page moves on by itself. */
  busy?: boolean;
}

/** What a page says and offers. Exported for its tests. */
export function shellPageContent(page: ShellPage): PageContent {
  const toLocal: Button =
    page.kind !== "unreachable" && page.kind !== "sign-in"
      ? { action: "show-local", label: "Switch to this computer" }
      : page.hasLocal === false
        ? { action: "choose-again", label: "Choose where the server runs" }
        : { action: "show-local", label: "Switch to this computer" };
  switch (page.kind) {
    case "first-run":
      return firstRunContent(page);
    case "cortex-address":
      return {
        title: page.cloud ? "Connect to your Cortex in the cloud" : "Connect to your Cortex",
        text: page.cloud
          ? "Host Cortex first, as the guide says. Then type its address here: you sign in to it in your browser, and this computer joins it to run tasks."
          : "Type the address of the Cortex on your other machine. You sign in to it in your browser, and this computer joins it to run tasks.",
        detail: null,
        form: {
          error: page.error,
          value: page.address,
          placeholder: "cortex.example.com",
          submit: page.checking ? "Checking…" : "Connect",
          disabled: page.checking,
        },
        busy: page.checking,
        buttons: [
          ...(page.cloud ? [{ action: "open-hosting-guide", label: "Open the hosting guide" } as Button] : []),
          { action: "choose-again", label: "Back" },
        ],
      };
    case "old-boards-export":
      return oldBoardsExportContent(page);
    case "cortex-starting":
      return {
        title: "Starting the server",
        text: "Cortex is starting on this computer. Your board opens in a moment.",
        detail: null,
        busy: true,
        buttons: [],
      };
    case "cortex-stopped":
      return {
        title: "The server on this computer isn't running",
        text: "Cortex didn't start, or it stopped. Nothing is lost: its data is kept. The log folder has what it wrote.",
        detail: page.error,
        buttons: [
          ...(page.canRestart ? [{ action: "restart-server", label: "Start it again", primary: true } as Button] : []),
          { action: "choose-again", label: "Choose where the server runs" },
          { action: "open-logs", label: "Open log folder" },
        ],
      };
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

function firstRunContent(page: Extract<ShellPage, { kind: "first-run" }>): PageContent {
  // Windows has no background service: Cortex there lives as long as the app (docs/guide/install.md).
  const whileOpen =
    page.platform === "win32"
      ? " It runs while the app is open, so for work overnight, put Cortex on a machine that is always on."
      : "";
  return {
    title: "Where should the server run?",
    text: "Cortex is the server that keeps your boards and hands tasks to your machines. Choose where it lives. You can change it later from the tray.",
    detail: null,
    notice:
      [
        page.refused ? `${page.refused} Nothing was changed.` : null,
        page.oldBoard
          ? `This computer has boards from before Cortex, in ${page.oldBoard}, and the app keeps them running until you choose. Nothing in that folder changes. Choose This computer, and Cortex's ${BOARDS_SETTINGS_PLACE} brings them in with all their history. For a Cortex in the cloud or elsewhere, export them to a file below and import it there, in the same place.`
          : null,
      ]
        .filter(Boolean)
        .join(" ") || null,
    choices: [
      {
        action: "choose-this-computer",
        title: "This computer",
        text: `Start Cortex here, with nothing to set up or sign in to. Tasks run on this computer.${whileOpen}`,
        recommended: true,
      },
      {
        action: "choose-cloud",
        title: "In the cloud",
        text: "Host Cortex yourself and reach it from anywhere. The guide walks you through it, then this computer connects.",
      },
      {
        action: "choose-elsewhere",
        title: "Somewhere else",
        text: "A Cortex already running on another machine. Sign in to it, and this computer runs tasks for it.",
      },
    ],
    buttons: [
      ...(page.oldBoard
        ? [
            { action: "export-old-boards", label: "Export the old boards to a file…" } as Button,
            { action: "keep-board", label: "Keep using this computer's board for now" } as Button,
          ]
        : []),
      ...(page.back ? [{ action: "retry", label: "Back" } as Button] : []),
    ],
  };
}

function oldBoardsExportContent(page: Extract<ShellPage, { kind: "old-boards-export" }>): PageContent {
  const back: Button = { action: "choose-again", label: "Back" };
  switch (page.status) {
    case "writing":
      return {
        title: "Exporting the old boards",
        text: `Writing every board, with its history and images, to ${page.file}. The old board server stops while it reads them and starts again after.`,
        detail: null,
        busy: true,
        buttons: [],
      };
    case "written":
      return {
        title: "The old boards are in a file",
        text: `Import it on your Cortex, in ${BOARDS_SETTINGS_PLACE} › Import a board file. It holds every task on them: keep it private.`,
        detail: page.lines,
        buttons: [{ action: "show-old-boards-file", label: "Show the file", primary: true }, back],
      };
    case "failed":
      return {
        title: "The old boards weren't exported",
        text: "Nothing was changed. What it said:",
        detail: page.lines,
        buttons: [{ action: "export-old-boards", label: "Try again", primary: true }, back],
      };
  }
}

function signInContent(page: Extract<ShellPage, { kind: "sign-in" }>, toLocal: Button): PageContent {
  const host = hostOf(page.cortexUrl);
  const signIn = (label: string): Button => ({ action: "sign-in", label, primary: true });
  switch (page.status) {
    case "waiting":
      return {
        title: "Continue in your browser",
        text: `Your browser is open at ${host}. Sign in there if it asks, then let the app sign in. This page moves on by itself.`,
        detail: null,
        busy: true,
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

const link = (action: ShellAction) => `${SHELL_ACTION_ORIGIN}/${action}`;

/** A whole page, as a `data:` URL the window loads. Its look follows the shell's light or dark theme. */
export function shellPageUrl(page: ShellPage, productName: string): string {
  const { title, text, detail, buttons, notice, choices, form, busy } = shellPageContent(page);
  const actions = buttons
    .map(
      ({ action, label, primary }) =>
        `<a class="button${primary ? " primary" : ""}" href="${link(action)}">${escapeHtml(label)}</a>`,
    )
    .join("");
  const choiceList = (choices ?? [])
    .map(
      ({ action, title: name, text: line, recommended }) =>
        `<a class="choice${recommended ? " recommended" : ""}" href="${link(action)}"><strong>${escapeHtml(name)}${
          recommended ? ' <span class="tag">Recommended</span>' : ""
        }</strong><span>${escapeHtml(line)}</span></a>`,
    )
    .join("");
  // A form needs no script: it submits to the reserved name like a button, with the address in the query.
  const addressForm = form
    ? `<form action="${link("connect")}" method="get"><label for="address">Address</label><input id="address" name="${ADDRESS_FIELD}" type="text" inputmode="url" autocomplete="url" spellcheck="false" autofocus required value="${escapeHtml(form.value)}" placeholder="${escapeHtml(form.placeholder)}"${form.error ? ' aria-invalid="true" aria-describedby="address-error"' : ""}${form.disabled ? " disabled" : ""}>${form.error ? `<p id="address-error" class="field-error" role="alert">${escapeHtml(form.error)}</p>` : ""}<button class="button primary" type="submit"${form.disabled ? " disabled" : ""}>${escapeHtml(form.submit)}</button></form>`
    : "";
  const wide = choices !== undefined;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action ${SHELL_ACTION_ORIGIN}">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(`${title} · ${productName}`)}</title>
<style>
:root{color-scheme:light dark}
body{margin:0;min-height:100vh;display:grid;place-items:center;font:15px/1.5 system-ui,sans-serif;background:light-dark(#f6f6f7,#161618);color:light-dark(#1c1c1f,#ececee)}
header{position:fixed;inset:0 0 auto 0;height:40px;-webkit-app-region:drag}
main{box-sizing:border-box;width:min(${wide ? "34rem" : "26rem"},calc(100vw - 2rem));margin:3.5rem 0 1.5rem;padding:1.75rem;border-radius:.75rem;background:light-dark(#fff,#202023);border:1px solid light-dark(#e2e2e5,#323236)}
h1{margin:0 0 .5rem;font-size:1.15rem;display:flex;align-items:center;gap:.6rem}
p{margin:0 0 1.25rem;color:light-dark(#5c5c63,#a5a5ad)}
pre{margin:0 0 1.25rem;padding:.6rem .75rem;border-radius:.5rem;background:light-dark(#f1f1f3,#18181b);font:12px/1.45 ui-monospace,monospace;white-space:pre-wrap;word-break:break-word;max-height:10rem;overflow:auto}
.notice{margin:0 0 1.25rem;padding:.7rem .85rem;border-radius:.5rem;background:light-dark(#fff8e6,#2b2414);border:1px solid light-dark(#f1dca4,#4a3d1c);color:inherit;font-size:.9rem}
a.button,button.button{display:block;box-sizing:border-box;width:100%;margin:0 0 .5rem;padding:.55rem 1rem;border-radius:.5rem;border:1px solid light-dark(#d4d4d8,#3d3d42);background:none;color:inherit;font:inherit;text-align:center;text-decoration:none;cursor:pointer}
a.button:hover,button.button:hover{background:light-dark(#f4f4f5,#27272a)}
a.primary,a.primary:hover,button.primary,button.primary:hover{background:light-dark(#1c1c1f,#ececee);color:light-dark(#fff,#161618);border-color:transparent}
button:disabled{opacity:.6;cursor:default}
a.choice{display:block;margin:0 0 .6rem;padding:.8rem 1rem;border-radius:.6rem;border:1px solid light-dark(#d4d4d8,#3d3d42);color:inherit;text-decoration:none}
a.choice:hover{background:light-dark(#f4f4f5,#27272a)}
a.choice.recommended{border:2px solid light-dark(#1c1c1f,#ececee);padding:calc(.8rem - 1px) calc(1rem - 1px)}
a.choice strong{display:flex;align-items:center;gap:.5rem;margin-bottom:.15rem}
a.choice span{display:block;font-size:.9rem;color:light-dark(#5c5c63,#a5a5ad)}
a.choice .tag{display:inline;font-size:.72rem;font-weight:600;padding:.05rem .45rem;border-radius:999px;background:light-dark(#1c1c1f,#ececee);color:light-dark(#fff,#161618)}
.choices{margin:0 0 1rem}
main>:last-child,.choices>:last-child{margin-bottom:0}
form{margin:0 0 .75rem}
label{display:block;margin:0 0 .3rem;font-size:.85rem;font-weight:600}
input[aria-invalid]{border-color:light-dark(#c62f2f,#f07171)}
.field-error{margin:-.4rem 0 .75rem;font-size:.85rem;color:light-dark(#b42323,#f39a9a)}
input{box-sizing:border-box;width:100%;margin:0 0 .75rem;padding:.55rem .7rem;border-radius:.5rem;border:1px solid light-dark(#c4c4ca,#46464c);background:light-dark(#fff,#18181b);color:inherit;font:inherit}
:focus-visible{outline:2px solid #4c8dff;outline-offset:2px}
.spinner{width:1rem;height:1rem;border-radius:50%;border:2px solid light-dark(#d4d4d8,#3d3d42);border-top-color:light-dark(#1c1c1f,#ececee);animation:spin 1s linear infinite}
@keyframes spin{to{transform:rotate(1turn)}}
@media (prefers-reduced-motion:reduce){.spinner{animation:none}}
</style></head><body><header></header><main>
<h1>${busy ? '<span class="spinner" aria-hidden="true"></span>' : ""}${escapeHtml(title)}</h1>
<p>${escapeHtml(text)}</p>${notice ? `<div class="notice">${escapeHtml(notice)}</div>` : ""}${
    choiceList ? `<div class="choices">${choiceList}</div>` : ""
  }${addressForm}${detail ? `<pre>${escapeHtml(detail)}</pre>` : ""}${actions}</main></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}
