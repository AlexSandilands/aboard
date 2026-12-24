import { BOARDS_SETTINGS_PLACE, STANDALONE_PAGE_TOKENS_CSS, type DesktopSignInStatus } from "@repo/contracts";

// The app's own pages, shown in the window in place of a board it can't show (docs/features/desktop.md#the-apps-own-pages).
// They run no script: each button is a link to `SHELL_ACTION_ORIGIN`, which the window never loads. main.ts catches the
// navigation and acts, only while one of these pages is on screen.

/** A reserved name (RFC 2606): nothing answers there, so a link to it can only ever be one of these buttons. */
export const SHELL_ACTION_ORIGIN = "https://app.invalid";

export const SHELL_ACTIONS = [
  "choose",
  "choose-again",
  "connect",
  "export-old-boards",
  "show-old-boards-file",
  "open-hosting-guide",
  "retry",
  "sign-in",
  "cancel-sign-in",
  "restart-server",
  "open-logs",
] as const;
export type ShellAction = (typeof SHELL_ACTIONS)[number];

/** The field of the address form, which submits to `connect` with it in the query. */
const ADDRESS_FIELD = "address";

/** The first run's places, the `place` its form submits to `choose`. */
export const SHELL_PLACES = ["this-computer", "cloud", "elsewhere"] as const;
export type ShellPlace = (typeof SHELL_PLACES)[number];
/** The first run's fields: the place chosen, and This computer's Bring in my old boards box (`on` when ticked). */
const PLACE_FIELD = "place";
const BRING_FIELD = "bring";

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

/**
 * The place the first run's form sent, and whether This computer's box to bring the old boards in was ticked, when `url`
 * is its submission; null otherwise. The box counts only with This computer.
 */
export function shellFormChoice(url: string): { place: ShellPlace; bring: boolean } | null {
  if (shellActionOf(url) !== "choose") return null;
  const query = new URL(url).searchParams;
  const place = SHELL_PLACES.find((known) => known === query.get(PLACE_FIELD));
  if (!place) return null;
  return { place, bring: place === "this-computer" && query.get(BRING_FIELD) === "on" };
}

/**
 * `canChoose` on the pages that say why Cortex isn't on screen: they offer to choose where the server runs, which a
 * development shell can't (it only attaches to the Cortex `pnpm dev` runs).
 */
export type ShellPage =
  /** Cortex didn't answer, or isn't a Cortex any more. */
  | { kind: "unreachable"; cortexUrl: string; error: string | null; canChoose: boolean }
  /** Cortex wants the app to sign in; `status` is how signing in through the browser goes. */
  | {
      kind: "sign-in";
      cortexUrl: string;
      status: DesktopSignInStatus | "signed-out";
      error: string | null;
      canChoose: boolean;
    }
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
   * The old board server's boards written to a file for a Cortex elsewhere: under way, written, or why not.
   * `lines` are what the command said: where the file is, how to import it, the machines to connect again.
   */
  | { kind: "old-boards-export"; status: "writing" | "written" | "failed"; file: string; lines: string }
  /** This computer's Cortex is starting. */
  | { kind: "cortex-starting" }
  /** This computer's Cortex didn't start, or stopped. */
  | { kind: "cortex-stopped"; error: string | null; canRestart: boolean; canChoose: boolean };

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

/** One of the first run's three places, a radio card with a line under it. */
interface Choice {
  place: ShellPlace;
  title: string;
  text: string;
  /** The one chosen unless another is: This computer. */
  recommended?: boolean;
  /**
   * This computer's box to bring the old boards in, with an old board's folder: ticked at first, and the card's line
   * for each state, ticked or not, in place of `text`.
   */
  bring?: { label: string; ticked: string; unticked: string };
  /** A link to export the old boards to a file, for a server elsewhere. */
  exportOldBoards?: boolean;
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
  const choose: Button[] =
    "canChoose" in page && page.canChoose ? [{ action: "choose-again", label: "Choose where the server runs" }] : [];
  switch (page.kind) {
    case "first-run":
      return firstRunContent(page);
    case "cortex-address":
      return {
        title: page.cloud ? "Connect to your server in the cloud" : "Connect to your server",
        // Connecting also joins this computer to the server, to run its tasks (joinChosenCortex): say so.
        text: "After sign-in, this computer will run tasks for this server. If another device manages it, allow this app there first.",
        detail: null,
        form: {
          error: page.error,
          value: page.address,
          placeholder: "board.example.com",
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
        text: "Your board opens in a moment.",
        detail: null,
        busy: true,
        buttons: [],
      };
    case "cortex-stopped":
      return {
        title: "The server on this computer isn't running",
        text: "Nothing is lost. The log folder says why.",
        detail: page.error,
        buttons: [
          ...(page.canRestart ? [{ action: "restart-server", label: "Start it again", primary: true } as Button] : []),
          ...choose,
          { action: "open-logs", label: "Open log folder" },
        ],
      };
    case "unreachable":
      return {
        title: "Can't reach the server",
        text: `${hostOf(page.cortexUrl)} didn't answer. The board opens once it does.`,
        detail: page.error,
        buttons: [{ action: "retry", label: "Try again", primary: true }, ...choose],
      };
    case "sign-in":
      return signInContent(page, choose);
  }
}

function firstRunContent(page: Extract<ShellPage, { kind: "first-run" }>): PageContent {
  // Windows has no background service: the server there lives as long as the app (docs/guide/install.md).
  const whileOpen = page.platform === "win32" ? " Runs while the app is open." : "";
  const old = page.oldBoard !== null;
  return {
    title: "Where should the server run?",
    text: "You can change it later from the tray.",
    detail: null,
    notice: page.refused ? `${page.refused} Nothing was changed.` : null,
    choices: [
      {
        place: "this-computer",
        title: "This computer",
        text: `Nothing to set up.${whileOpen}`,
        recommended: true,
        // The boards from before are read from their folder, never changed, and come in once the owner confirms in
        // Settings, as only the owner at a page may bring them.
        ...(old
          ? {
              bring: {
                label: "Bring in my old boards",
                ticked: `Your old boards come in once you confirm in Settings.${whileOpen}`,
                unticked: `Starts with an empty board. The old boards' folder is left as it is.${whileOpen}`,
              },
            }
          : {}),
      },
      {
        place: "cloud",
        title: "In the cloud",
        text: "Host it yourself and reach it from anywhere.",
        exportOldBoards: old,
      },
      {
        place: "elsewhere",
        title: "Somewhere else",
        text: "Sign in to a server on another machine.",
        exportOldBoards: old,
      },
    ],
    buttons: page.back ? [{ action: "retry", label: "Back" }] : [],
  };
}

function oldBoardsExportContent(page: Extract<ShellPage, { kind: "old-boards-export" }>): PageContent {
  const back: Button = { action: "choose-again", label: "Back" };
  switch (page.status) {
    case "writing":
      return {
        title: "Exporting the old boards",
        text: `Writing every board, with its history and images, to ${page.file}.`,
        detail: null,
        busy: true,
        buttons: [],
      };
    case "written":
      return {
        title: "The old boards are in a file",
        text: `Import it on your server, in ${BOARDS_SETTINGS_PLACE} › Add from a file. Keep it private.`,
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

function signInContent(page: Extract<ShellPage, { kind: "sign-in" }>, choose: Button[]): PageContent {
  const host = hostOf(page.cortexUrl);
  const signIn = (label: string): Button => ({ action: "sign-in", label, primary: true });
  switch (page.status) {
    case "waiting":
      return {
        title: "Continue in your browser",
        text: `Finish in your browser, at ${host}. This page moves on by itself.`,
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
        text: "The app isn't signed in.",
        detail: null,
        buttons: [signIn("Sign in again"), ...choose],
      };
    case "expired":
      return {
        title: "The sign-in took too long",
        text: "Finish in the browser within ten minutes.",
        detail: null,
        buttons: [signIn("Sign in again"), ...choose],
      };
    case "failed":
      return {
        title: "Couldn't sign in",
        text: `The app couldn't sign in to ${host}.`,
        detail: page.error,
        buttons: [signIn("Try again"), ...choose],
      };
    case "signed-out":
      return {
        title: "Signed out",
        text: "The app's session ended or was revoked.",
        detail: null,
        buttons: [signIn("Sign in"), ...choose],
      };
    case "idle":
      return {
        title: `Sign in to ${host}`,
        text: "",
        detail: null,
        buttons: [signIn("Sign in with your browser"), ...choose],
      };
  }
}

const link = (action: ShellAction) => `${SHELL_ACTION_ORIGIN}/${action}`;

/**
 * The app's mark: the web favicon (`apps/web/public/favicons/a-card.svg`, which the build also rasterises for the window
 * and tray), inline as the page may load nothing. A test keeps it the same as the file.
 */
export const LOGO_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#16161b"/><path d="M8.5 25.5L16 6.5L23.5 25.5" fill="none" stroke="#a5b4fc" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/><rect x="10" y="16.5" width="12" height="4.6" rx="1.6" fill="#6366f1"/></svg>';

/** Lucide's 24px outlines (ISC licence), for the diagram. */
const DIAGRAM_ICONS = {
  laptop:
    '<path d="M18 5a2 2 0 0 1 2 2v8.526a2 2 0 0 0 .212.897l1.068 2.127a1 1 0 0 1-.9 1.45H3.62a1 1 0 0 1-.9-1.45l1.068-2.127A2 2 0 0 0 4 15.526V7a2 2 0 0 1 2-2z"/><path d="M20.054 15.987H3.946"/>',
  folder:
    '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  cloud: '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>',
  server:
    '<rect width="20" height="8" x="2" y="2" rx="2" ry="2"/><rect width="20" height="8" x="2" y="14" rx="2" ry="2"/><line x1="6" x2="6.01" y1="6" y2="6"/><line x1="6" x2="6.01" y1="18" y2="18"/>',
} as const;

/** A box of the diagram: an icon, a name and what it does there. `faint` is what is left as it is. */
function diagramNode(
  y: number,
  icon: keyof typeof DIAGRAM_ICONS,
  name: string,
  role: string,
  { faint = false, main = false } = {},
): string {
  return `<g class="node${faint ? " faint" : ""}${main ? " main" : ""}" transform="translate(12 ${y})"><rect width="216" height="58" rx="10"/><g class="icon" transform="translate(16 17)">${DIAGRAM_ICONS[icon]}</g><text x="54" y="25" class="name">${escapeHtml(name)}</text><text x="54" y="43" class="role">${escapeHtml(role)}</text></g>`;
}

/** An arrow from the box above to the one below, with what goes along it; both ways for a server and its machine. */
const diagramArrow = (label: string, { both = false } = {}): string =>
  `<g class="arrow"><path d="M120 82v44"/><path d="M113 119l7 7 7-7"/>${both ? '<path d="M113 89l7-7 7 7"/>' : ""}<text x="134" y="108">${escapeHtml(label)}</text></g>`;

/**
 * The first run's diagram, one for each choice: which the page shows follows the radio and the box by CSS, as the page
 * runs no script. Hidden from screen readers: each card's text says the same.
 */
function firstRunDiagrams(oldBoard: boolean): string {
  // `box` crops to the boxes drawn: with no boards from before, This computer alone.
  const svg = (variant: string, body: string, box = "0 0 240 208") =>
    `<svg class="diagram d-${variant}" viewBox="${box}" role="presentation">${body}</svg>`;
  const here = (role: string) => diagramNode(138, "laptop", "This computer", role, { main: true });
  return [
    oldBoard
      ? svg(
          "bring",
          diagramNode(12, "folder", "Your old boards", "Read, never changed") +
            diagramArrow("brought in") +
            here("Runs the server"),
        )
      : "",
    svg(
      "fresh",
      (oldBoard
        ? diagramNode(12, "folder", "Your old boards", "Left as it is", { faint: true }) +
          '<g class="arrow faint"><path d="M120 82v44" stroke-dasharray="3 5"/><text x="134" y="108">not brought in</text></g>'
        : "") + here("Runs the server, new board"),
      oldBoard ? undefined : "0 126 240 82",
    ),
    svg(
      "cloud",
      diagramNode(12, "cloud", "Your cloud server", "Keeps the boards") +
        diagramArrow("tasks", { both: true }) +
        here("Runs tasks for it"),
    ),
    svg(
      "elsewhere",
      diagramNode(12, "server", "A server elsewhere", "On another machine") +
        diagramArrow("tasks", { both: true }) +
        here("Runs tasks for it"),
    ),
  ].join("");
}

/** The first run's form: a radio card for each place, This computer's box, and Continue, submitted to `choose`. */
function firstRunForm(choices: readonly Choice[], buttons: readonly Button[]): string {
  const cards = choices
    .map(({ place, title, text, recommended, bring, exportOldBoards }) => {
      const id = `place-${place}`;
      const line = bring
        ? `<span class="line when-ticked">${escapeHtml(bring.ticked)}</span><span class="line when-unticked">${escapeHtml(bring.unticked)}</span>`
        : `<span class="line">${escapeHtml(text)}</span>`;
      const box = bring
        ? `<label class="bring"><input type="checkbox" name="${BRING_FIELD}" id="bring" checked>${escapeHtml(bring.label)}</label>`
        : "";
      const exportLink = exportOldBoards
        ? `<a class="export" href="${link("export-old-boards")}">Export the old boards to a file…</a>`
        : "";
      return `<div class="choice" id="choice-${place}"><label class="pick"><input type="radio" name="${PLACE_FIELD}" value="${place}" id="${id}"${recommended ? " checked" : ""}><span class="radio" aria-hidden="true"></span><strong>${escapeHtml(title)}${
        recommended ? ' <span class="tag">Recommended</span>' : ""
      }</strong>${line}</label>${box}${exportLink}</div>`;
    })
    .join("");
  const back = buttons
    .map(({ action, label }) => `<a class="button" href="${link(action)}">${escapeHtml(label)}</a>`)
    .join("");
  return `<form class="first-run" action="${link("choose")}" method="get"><fieldset><legend class="sr-only">Where the server runs</legend>${cards}</fieldset><div class="actions"><button class="button primary" type="submit">Continue</button>${back}</div></form>`;
}

/** The first run's CSS: two columns, the diagram for what is chosen, and the cards. */
const FIRST_RUN_CSS = `
main.wide{width:min(50rem,calc(100vw - 2rem));padding:2rem}
.brand{display:flex;align-items:center;gap:.6rem;margin:0 0 1.5rem;font-weight:650;font-size:1rem;letter-spacing:-.01em}
.brand svg{width:1.9rem;height:1.9rem;flex:none;border-radius:.45rem;box-shadow:0 0 0 1px var(--border),0 1px 2px rgb(0 0 0 / .15)}
.first-run-grid{display:grid;grid-template-columns:minmax(0,1fr) 15.5rem;gap:2rem;align-items:start}
.first-run-grid h1{font-size:1.35rem;margin:0 0 .35rem}
fieldset{border:0;margin:0 0 1.25rem;padding:0;display:grid;gap:.6rem}
.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.choice{position:relative;border-radius:.7rem;border:1px solid var(--input);background:var(--surface);transition:border-color .15s,background-color .15s,box-shadow .15s}
.choice:hover{background:var(--muted)}
.choice:has(.pick input:checked){border-color:var(--accent);box-shadow:0 0 0 1px var(--accent)}
.choice:has(.pick input:focus-visible){outline:2px solid var(--focus);outline-offset:2px}
.pick{display:grid;grid-template-columns:1.1rem 1fr;column-gap:.75rem;padding:.85rem 1rem;cursor:pointer;margin:0;font-size:inherit;font-weight:inherit}
.pick input{position:absolute;opacity:0;pointer-events:none}
.radio{grid-row:1/span 2;margin-top:.2rem;width:1.1rem;height:1.1rem;box-sizing:border-box;border-radius:50%;border:2px solid var(--input);background:var(--surface)}
.pick input:checked+.radio{border:5px solid var(--accent)}
.pick strong{display:flex;align-items:center;gap:.5rem;margin-bottom:.1rem}
.pick .line{font-size:.9rem;color:var(--text-muted)}
.tag{font-size:.7rem;font-weight:600;padding:.05rem .45rem;border-radius:999px;background:var(--message-action);color:var(--message-action-foreground)}
.choice:has(#bring:checked) .when-unticked,.choice:not(:has(#bring:checked)) .when-ticked{display:none}
.bring{display:flex;align-items:center;gap:.5rem;margin:-.2rem 1rem .85rem 2.85rem;font-size:.9rem;font-weight:500;cursor:pointer}
.bring input{width:1rem;height:1rem;margin:0;accent-color:var(--message-action)}
.export{display:inline-block;margin:-.35rem 1rem .8rem 2.85rem;font-size:.85rem;color:var(--text-muted)}
.export:hover{color:var(--text)}
.choice:not(:has(.pick input:checked)) .bring{display:none}
.actions{display:flex;gap:.5rem}
.actions .button{width:auto;margin:0;padding-inline:1.4rem}
.illustration{margin:0;padding:1rem .5rem;border-radius:.75rem;background:var(--canvas);border:1px solid var(--border)}
.diagram{display:none;width:100%;height:auto}
main:has(#place-this-computer:checked):has(#bring:checked) .d-bring,
main:has(#place-this-computer:checked):not(:has(#bring:checked)) .d-fresh,
main:has(#place-cloud:checked) .d-cloud,
main:has(#place-elsewhere:checked) .d-elsewhere{display:block;animation:appear .2s ease-out}
.diagram .node rect{fill:var(--surface);stroke:var(--input)}
.diagram .node.main rect{stroke:var(--accent);stroke-width:1.5}
.diagram .node.faint{opacity:.45}
.diagram .node.faint rect{stroke-dasharray:4 3}
.diagram .icon{fill:none;stroke:var(--text-muted);stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.diagram .node.main .icon{stroke:var(--accent)}
.diagram text{font:12px system-ui,sans-serif;fill:var(--text-muted)}
.diagram .name{font-weight:600;font-size:13px;fill:var(--text)}
.diagram .arrow path{fill:none;stroke:var(--accent);stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.diagram .arrow text{font-size:11.5px}
.diagram .arrow.faint{opacity:.55}
.diagram .arrow.faint path{stroke:var(--text-muted)}
@keyframes appear{from{opacity:0;transform:translateY(4px)}}
@media (max-width:44rem){.first-run-grid{grid-template-columns:1fr}.illustration{width:100%;max-width:17rem;justify-self:center;box-sizing:border-box}}
@media (prefers-reduced-motion:reduce){.choice{transition:none}.diagram{animation:none!important}}`;

/** A whole page, as a `data:` URL the window loads. Its look follows the shell's light or dark theme. */
export function shellPageUrl(page: ShellPage, productName: string): string {
  const { title, text, detail, buttons, notice, choices, form, busy } = shellPageContent(page);
  const actions = buttons
    .map(
      ({ action, label, primary }) =>
        `<a class="button${primary ? " primary" : ""}" href="${link(action)}">${escapeHtml(label)}</a>`,
    )
    .join("");
  // A form needs no script: it submits to the reserved name like a button, with the address in the query.
  const addressForm = form
    ? `<form action="${link("connect")}" method="get"><label for="address">Address</label><input id="address" name="${ADDRESS_FIELD}" type="text" inputmode="url" autocomplete="url" spellcheck="false" autofocus required value="${escapeHtml(form.value)}" placeholder="${escapeHtml(form.placeholder)}"${form.error ? ' aria-invalid="true" aria-describedby="address-error"' : ""}${form.disabled ? " disabled" : ""}>${form.error ? `<p id="address-error" class="field-error" role="alert">${escapeHtml(form.error)}</p>` : ""}<button class="button primary" type="submit"${form.disabled ? " disabled" : ""}>${escapeHtml(form.submit)}</button></form>`
    : "";
  const heading = `<h1>${busy ? '<span class="spinner" aria-hidden="true"></span>' : ""}${escapeHtml(title)}</h1>
${text ? `<p>${escapeHtml(text)}</p>` : ""}${notice ? `<div class="notice" role="status">${escapeHtml(notice)}</div>` : ""}`;
  const body =
    choices && page.kind === "first-run"
      ? `<main class="wide"><div class="brand">${LOGO_SVG}<span>${escapeHtml(productName)}</span></div><div class="first-run-grid"><div>${heading}${firstRunForm(choices, buttons)}</div><figure class="illustration" aria-hidden="true">${firstRunDiagrams(page.oldBoard !== null)}</figure></div></main>`
      : `<main>${heading}${addressForm}${detail ? `<pre>${escapeHtml(detail)}</pre>` : ""}${actions}</main>`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action ${SHELL_ACTION_ORIGIN}">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(`${title} · ${productName}`)}</title>
<style>
${STANDALONE_PAGE_TOKENS_CSS}
body{margin:0;min-height:100vh;display:grid;place-items:center;font:15px/1.5 system-ui,sans-serif;background:var(--canvas);color:var(--text)}
header{position:fixed;inset:0 0 auto 0;height:40px;-webkit-app-region:drag}
main{box-sizing:border-box;width:min(26rem,calc(100vw - 2rem));margin:3.5rem 0 1.5rem;padding:1.75rem;border-radius:.75rem;background:var(--surface);border:1px solid var(--border)}
h1{margin:0 0 .5rem;font-size:1.15rem;display:flex;align-items:center;gap:.6rem}
p{margin:0 0 1.25rem;color:var(--text-muted)}
pre{margin:0 0 1.25rem;padding:.6rem .75rem;border-radius:.5rem;background:var(--muted);font:12px/1.45 ui-monospace,monospace;white-space:pre-wrap;word-break:break-word;max-height:10rem;overflow:auto}
.notice{margin:0 0 1.25rem;padding:.7rem .85rem;border-radius:.5rem;background:light-dark(#fff8e6,#2b2414);border:1px solid light-dark(#f1dca4,#4a3d1c);color:inherit;font-size:.9rem}
a.button,button.button{display:block;box-sizing:border-box;width:100%;margin:0 0 .5rem;padding:.55rem 1rem;border-radius:.5rem;border:1px solid var(--input);background:none;color:inherit;font:inherit;text-align:center;text-decoration:none;cursor:pointer}
a.button:hover,button.button:hover{background:var(--muted)}
a.primary,a.primary:hover,button.primary,button.primary:hover{background:var(--message-action);color:var(--message-action-foreground);border-color:transparent}
button:disabled{opacity:.6;cursor:default}
main>:last-child{margin-bottom:0}
form{margin:0 0 .75rem}
label{display:block;margin:0 0 .3rem;font-size:.85rem;font-weight:600}
input[aria-invalid]{border-color:light-dark(#c62f2f,#f07171)}
.field-error{margin:-.4rem 0 .75rem;font-size:.85rem;color:light-dark(#b42323,#f39a9a)}
input[type=text]{box-sizing:border-box;width:100%;margin:0 0 .75rem;padding:.55rem .7rem;border-radius:.5rem;border:1px solid var(--input);background:var(--surface);color:inherit;font:inherit}
:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
.spinner{width:1rem;height:1rem;border-radius:50%;border:2px solid var(--input);border-top-color:var(--text);animation:spin 1s linear infinite}
@keyframes spin{to{transform:rotate(1turn)}}
@media (prefers-reduced-motion:reduce){.spinner{animation:none}}${page.kind === "first-run" ? FIRST_RUN_CSS : ""}
</style></head><body><header></header>${body}</body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}
