import { z } from "zod";
import type { DesktopAppearanceAnswer, DesktopAppearanceAsk, DesktopLeaveAsk } from "./appControl.ts";
import { BoardId } from "./boards.ts";
import { brandEnv } from "./brand.ts";
import { LabelHue } from "./labels.ts";

/**
 * The `<meta>` with which the web app's HTML says at which ends of the window it makes room for native controls. Over a page
 * without `start` in it, from before a Mac's app, the desktop shell keeps a strip free for the traffic lights itself.
 */
export const WINDOW_CONTROLS_META = "window-controls";

/** The web app's theme choice; the desktop shell styles the native window controls to match. */
export type DesktopTheme = "light" | "dark" | "system";

/** An OS notification the page asks the shell to show. */
export interface DesktopNotification {
  id: string;
  title: string;
  body: string;
  /** The task a click opens. */
  taskId: string | null;
  /**
   * A settings target a click opens instead (`board.desktop`). Set by the shell's own notifications (an update) and by a
   * device that asks to manage Cortex; they aren't board notifications, so there is nothing to mark read.
   */
  settingsTarget?: string;
}

/**
 * How this install gets updates. `self-update`: the Windows installer and the AppImage download and install new
 * versions themselves. `notice-only`: package-manager installs (.deb, .rpm, tarball, pacman, AUR) are only told a
 * new version is out. `disabled`: dev and sandbox shells and builds from source; `disabledReason` says which.
 */
export const DesktopUpdateMode = z.enum(["self-update", "notice-only", "disabled"]);
export type DesktopUpdateMode = z.infer<typeof DesktopUpdateMode>;

/**
 * Where an update stands. `idle` before the first check; `ready` once a self-update is downloaded; `available` when a
 * notice-only install learns of a newer version; `error` when the last check failed.
 */
export const DesktopUpdateStatus = z.enum([
  "idle",
  "checking",
  "up-to-date",
  "downloading",
  "ready",
  "installing",
  "available",
  "error",
]);
export type DesktopUpdateStatus = z.infer<typeof DesktopUpdateStatus>;

/** The shell's one update state, which the tray, Settings and the title-bar pill all show. */
export const DesktopUpdateState = z.object({
  mode: DesktopUpdateMode,
  disabledReason: z.string().nullable(),
  /** The running version. */
  currentVersion: z.string(),
  /** Whether the shell checks by itself (hourly). Check now works either way. */
  autoCheck: z.boolean(),
  status: DesktopUpdateStatus,
  /** The newer version being downloaded, ready or available. */
  version: z.string().nullable(),
  /** Download progress, 0-100, while downloading. */
  percent: z.number().nullable(),
  /** When the last check finished (ms since the epoch), successful or not. */
  checkedAt: z.number().nullable(),
  /** Why the last check or install failed, in a sentence. */
  error: z.string().nullable(),
  /** On a notice-only install, how to get the new version: through pacman, or a download from the release page. */
  noticeVia: z.enum(["pacman", "download"]).nullable(),
  /**
   * Whether this install takes Insiders pre-releases (`1.5.0-rc.1`) as well as releases. Defaults keep a page newer
   * than its shell working.
   */
  insiders: z.boolean().default(false),
  /**
   * What decides `insiders`: the user's switch (`setting`), or the package that was installed (`package`): the Arch
   * `<name>-insiders` package gets pre-releases and `<name>` doesn't, and pacman serves what the package is.
   */
  insidersFrom: z.enum(["setting", "package"]).default("setting"),
});
export type DesktopUpdateState = z.infer<typeof DesktopUpdateState>;

/**
 * A published release as the release notes dialog shows it. The shell reads the GitHub release and splits its body
 * with `splitReleaseNotes`: `highlights` is the user-facing Markdown (empty when the release has none), `details` the
 * generated list of pull requests.
 */
export const DesktopRelease = z.object({
  /** `1.4.2`, without the tag's `v`. */
  version: z.string(),
  name: z.string(),
  /** ISO 8601, or null when GitHub gives none. */
  publishedAt: z.string().nullable(),
  /** The release page. */
  url: z.string(),
  highlights: z.string(),
  details: z.string(),
});
export type DesktopRelease = z.infer<typeof DesktopRelease>;

/**
 * Every published release up to the running version, newest first; or why they couldn't be read, with the page that
 * lists them on GitHub instead.
 */
export const DesktopReleaseList = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), releases: z.array(DesktopRelease) }),
  z.object({ ok: z.literal(false), error: z.string(), url: z.string().nullable() }),
]);
export type DesktopReleaseList = z.infer<typeof DesktopReleaseList>;

/**
 * Whether the release notes dialog should open by itself. `since` is the version the user last saw when this launch is
 * the first on a newer one (the releases after it, up to `currentVersion`, are new); null otherwise: a fresh install,
 * the same version, updates turned off by the build, or `showReleaseNotes` off.
 */
export const DesktopWhatsNew = z.object({
  currentVersion: z.string(),
  since: z.string().nullable(),
  /** Show the release notes after an update (prefs; the dialog's checkbox and the Settings switch). */
  showReleaseNotes: z.boolean(),
});
export type DesktopWhatsNew = z.infer<typeof DesktopWhatsNew>;

/** A release body split into what the dialog shows first and the generated list it folds away. */
export interface ReleaseNotesParts {
  highlights: string;
  details: string;
}

/** A line that starts the generated part: `## Details`, or `## What's Changed` in releases from before the format. */
const DETAILS_HEADING = /^##[ \t]+(details|what['’]s changed)[ \t]*#*[ \t]*$/im;
const HIGHLIGHTS_HEADING = /^##[ \t]+highlights[ \t]*#*[ \t]*$/im;

/**
 * Splits a release body (docs/features/releases.md: `## Highlights`, then `## Details`) at its Details heading. The
 * headings themselves are dropped. A body with neither heading is all highlights, as a hand-written one would be.
 */
export function splitReleaseNotes(body: string | null | undefined): ReleaseNotesParts {
  const text = (body ?? "").replace(/\r\n?/g, "\n");
  const details = DETAILS_HEADING.exec(text);
  const head = details ? text.slice(0, details.index) : text;
  const tail = details ? text.slice(details.index + details[0].length) : "";
  const highlights = HIGHLIGHTS_HEADING.exec(head);
  return {
    highlights: (highlights ? head.slice(highlights.index + highlights[0].length) : head).trim(),
    details: tail.trim(),
  };
}

/**
 * The unread count as the shell shows it: a number on the taskbar button and a dot on the tray icon. Windows has no
 * numeric badge API, only an overlay image, so the page draws one (`overlay`, a PNG data URL) and the shell applies it.
 */
export interface DesktopBadge {
  count: number;
  /** Read aloud by screen readers for the overlay, e.g. "3 unread notifications". */
  description: string;
  overlay: string | null;
}

/**
 * The board of Cortex's on screen, or to show (docs/features/desktop.md#boards-on-a-cortex); `board` null is its default
 * board. Every board the app shows is a board of the one Cortex it was given the address of.
 */
export const DesktopBoardChoice = z.object({ board: BoardId.nullable() });
export type DesktopBoardChoice = z.infer<typeof DesktopBoardChoice>;

/** A board of the list in the tray and in Settings. */
export const DesktopListedBoard = z.object({
  id: BoardId,
  name: z.string(),
  color: LabelHue,
  /** Only the one on screen is listed while archived, as the board's own switcher does. */
  archived: z.boolean(),
  isDefault: z.boolean(),
});
export type DesktopListedBoard = z.infer<typeof DesktopListedBoard>;

/**
 * Cortex's boards, as the app last read them. `status` says why it lists none, or is `ok`:
 * - `loading`: not asked yet.
 * - `not-set`: the app has no Cortex address.
 * - `signed-out`: Cortex wants the app to sign in.
 * - `unreachable`: no answer, or not a server of ours.
 */
export const DesktopBoardList = z.object({
  status: z.enum(["ok", "loading", "not-set", "signed-out", "unreachable"]),
  boards: z.array(DesktopListedBoard),
  /** What went wrong, in a sentence; null when nothing did. */
  error: z.string().nullable(),
});
export type DesktopBoardList = z.infer<typeof DesktopBoardList>;

/**
 * Signing the app in to Cortex through the browser (ADR 0036). `waiting`: the browser is open at Cortex's question.
 * `cancelled`: the owner said no there, or here. `expired`: no answer in time. `failed`: `error` says why.
 */
export const DesktopSignInStatus = z.enum(["idle", "waiting", "cancelled", "expired", "failed"]);
export type DesktopSignInStatus = z.infer<typeof DesktopSignInStatus>;

/** Everything the tray's and Settings' board list shows. Fields a newer shell adds are dropped, not refused. */
export const DesktopBoards = z.object({
  shown: DesktopBoardChoice,
  /** The Cortex address, as an origin (`https://cortex.example.com`); null until one is given. */
  cortexUrl: z.string().nullable(),
  list: DesktopBoardList,
  signIn: z.object({ status: DesktopSignInStatus, error: z.string().nullable() }),
});
export type DesktopBoards = z.infer<typeof DesktopBoards>;

/**
 * This computer's runner, as Use this computer on a Cortex page shows it (docs/features/desktop.md#use-this-computer).
 * `stopped`: this computer's server isn't running, so nothing can be asked of it; `error` says why.
 */
export const DesktopThisComputer = z.object({
  status: z.enum(["ok", "stopped"]),
  /** The runner's install, which the board's Fleet knows a machine by; null until it has started once. */
  instanceId: z.string().nullable(),
  name: z.string().nullable(),
  /** The board it works for; null when none. */
  board: z.object({ name: z.string(), instanceId: z.string() }).nullable(),
  /** Why its connection to that board is down; null when it is up, or there is none. */
  notConnected: z.string().nullable(),
  error: z.string().nullable(),
});
export type DesktopThisComputer = z.infer<typeof DesktopThisComputer>;

/** `useThisComputer`'s answer. `declined`: the user said no in the app's dialog, and nothing changed. */
export const DesktopUseThisComputerResult = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("joined"), computer: DesktopThisComputer }),
  z.object({ outcome: z.literal("declined") }),
  z.object({ outcome: z.literal("failed"), error: z.string() }),
]);
export type DesktopUseThisComputerResult = z.infer<typeof DesktopUseThisComputerResult>;

/** What a page may offer about which server the app shows (docs/features/desktop.md#switching-from-a-page). */
export const DesktopServerChoice = z.object({
  /** The app can ask where the server runs: not in a development shell. */
  canChoose: z.boolean(),
  /**
   * The app can follow a server that moved to another address. Not while it runs the server itself: it follows that one's
   * move when the server stops, and leaving sooner would stop it before its owner has finished the move.
   */
  canFollow: z.boolean(),
});
export type DesktopServerChoice = z.infer<typeof DesktopServerChoice>;

/** `followMovedServer`'s answer. `declined`: the user said no in the app's dialog, and nothing changed. */
export const DesktopFollowResult = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("switched") }),
  z.object({ outcome: z.literal("declined") }),
  z.object({ outcome: z.literal("failed"), error: z.string() }),
]);
export type DesktopFollowResult = z.infer<typeof DesktopFollowResult>;

/**
 * Keep this computer connected when the app is closed (docs/features/desktop.md#when-the-app-is-closed, ADR 0058): whether
 * the background service runs this computer's server, or the app does.
 */
export const DesktopKeepConnected = z.object({
  on: z.boolean(),
  /** This computer runs Cortex itself, so that stays on too, for every device that uses it. */
  cortexHere: z.boolean(),
  /** The switch being made. It can be taken back until `switching`, when servers stop and start. */
  change: z
    .object({
      to: z.boolean(),
      stage: z.enum(["downloading", "waiting", "switching"]),
      /** While waiting: everything that has to finish first, and the agents among it. */
      work: z.number(),
      agents: z.number(),
      /** While waiting: what Cortex itself is in the middle of, in a sentence, where it is here. */
      busy: z.string().nullable(),
    })
    .nullable(),
  /** Why it can't be switched now, in a sentence. */
  refusal: z.string().nullable(),
  /** The last try, when it failed. It changed nothing, unless `stopped`: this computer's server didn't start again either. */
  failed: z.object({ to: z.boolean(), why: z.string(), stopped: z.boolean() }).nullable(),
  /** Set while the service ends when the user logs out: what to run once, with a password, so that it doesn't. */
  lingerCommand: z.string().nullable(),
});
export type DesktopKeepConnected = z.infer<typeof DesktopKeepConnected>;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** The parts of a WHATWG URL read here; contracts are built without the DOM's or Node's types. */
interface ParsedUrl {
  protocol: string;
  hostname: string;
  username: string;
  password: string;
  pathname: string;
  search: string;
  hash: string;
  origin: string;
}

function parseUrl(text: string): ParsedUrl | null {
  try {
    return new (globalThis as unknown as { URL: new (text: string) => ParsedUrl }).URL(text);
  } catch {
    return null;
  }
}

/**
 * Whether an address is loopback, which is another server on every computer: a computer's own Cortex has one, and a
 * server moved back to it answers there alone.
 */
export const isLoopbackAddress = (text: string): boolean => LOOPBACK_HOSTS.has(parseUrl(text)?.hostname ?? "");

/**
 * A Cortex address as typed (`cortex.example.com`, `https://cortex.example.com/`) as the origin the app keeps, or why it
 * can't be one. https only, except on this computer, to try one; and the server's own address, not a page of it.
 */
export function parseCortexAddress(text: string): { url: string } | { error: string } {
  const typed = text.trim();
  if (!typed) return { error: "Type the address of your Cortex." };
  const withScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(typed) ? typed : `https://${typed}`;
  const url = parseUrl(withScheme);
  if (!url) return { error: "That isn't a web address." };
  if (url.username || url.password) return { error: "Leave the name and password out of the address." };
  if (url.protocol === "http:" && !LOOPBACK_HOSTS.has(url.hostname)) {
    return { error: "Cortex is reached over https; plain http is only for one on this computer." };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return { error: "Cortex is reached over https." };
  if ((url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) {
    return { error: "Give the server's address only, without a page or a board in it." };
  }
  return { url: url.origin };
}

/** API the desktop shell's preload exposes as `window.desktopBridge`. Absent in a plain browser. */
export interface DesktopBridge {
  setTheme(theme: DesktopTheme): void;
  /**
   * The page's background as `#rrggbb`, so the window behind it and the title bar match the board's theme. Optional:
   * a shell from before themes has no such method, and the page can be newer than the shell it runs in.
   */
  setBackgroundColor?(color: string): void;
  /** Shows an OS notification. Clicking it brings the window forward and calls the `onNotificationClick` listeners. */
  notify(notification: DesktopNotification): void;
  setBadge(badge: DesktopBadge): void;
  /** Returns the unsubscribe function. */
  onNotificationClick(listener: (notification: DesktopNotification) => void): () => void;
  /**
   * Updates of the desktop app itself. Optional, like `setBackgroundColor`: a shell from before updates has none.
   * `getUpdateState` resolves to the current state; `onUpdateState` gets every change after that.
   */
  getUpdateState?(): Promise<DesktopUpdateState>;
  /** Returns the unsubscribe function. */
  onUpdateState?(listener: (state: DesktopUpdateState) => void): () => void;
  /** Checks now, whether or not automatic checks are on. */
  checkForUpdates?(): void;
  /** Stops the server, installs the downloaded update and restarts the app. Only does something while `ready`. */
  installUpdate?(): void;
  setAutoCheckUpdates?(enabled: boolean): void;
  /**
   * Takes Insiders pre-releases too, or stops taking them; either checks again. Turning it off never goes back a
   * version. Optional: a shell from before Insiders has none. Does nothing where the package decides (`insidersFrom`).
   */
  setInsiders?(enabled: boolean): void;
  /** Opens the release page of the newer version (or the releases list) in the browser. */
  openReleaseNotes?(): void;
  /**
   * The release notes dialog. Optional, like the update methods: a shell from before release notes has none, and
   * the page then never opens the dialog. `getWhatsNew` says whether this launch should open it (see
   * `DesktopWhatsNew`); `listReleases` fetches the published releases from GitHub, once per run.
   */
  getWhatsNew?(): Promise<DesktopWhatsNew>;
  listReleases?(): Promise<DesktopReleaseList>;
  /**
   * The dialog was closed: the running version counts as seen, so it doesn't open again until the next update.
   * `stopShowing` (the dialog's "Don't show after updates") also turns `showReleaseNotes` off.
   */
  dismissWhatsNew?(stopShowing: boolean): void;
  setShowReleaseNotes?(enabled: boolean): void;
  /** What `getWhatsNew` answers changed outside the page, from the command line. Returns the unsubscribe function. */
  onWhatsNew?(listener: (whatsNew: DesktopWhatsNew) => void): () => void;
  /**
   * The command line reads or changes how the app looks (ADR 0062). That is kept in this page's storage, so the page
   * checks and saves it, and answers. It also says whether it can go without losing something unsaved. One listener; an ask from before it is there waits a moment for it. Returns the
   * unsubscribe function.
   */
  onAppearanceAsk?(listener: (ask: DesktopAppearanceAsk | DesktopLeaveAsk) => DesktopAppearanceAnswer): () => void;
  /**
   * The boards of Cortex's the app can show (`DesktopBoards`). Optional, like the rest: a shell from before Cortex has
   * none, and the page then shows no list. `getBoards` asks Cortex again.
   */
  getBoards?(): Promise<DesktopBoards>;
  /** Returns the unsubscribe function. */
  onBoards?(listener: (boards: DesktopBoards) => void): () => void;
  /** Shows that board in the window. A board that isn't in the list is Cortex's default. */
  showBoard?(choice: DesktopBoardChoice): void;
  /**
   * Which board the page's address names (docs/features/desktop.md#boards-on-a-cortex), said as the page loads: the address has the board's
   * name, and the app goes by its id. For an app without it, the page keeps the id in its address.
   */
  boardShown?(choice: DesktopBoardChoice): void;
  /** Opens the browser at Cortex's question to let the app sign in, and waits for its answer. */
  signInToCortex?(): void;
  cancelCortexSignIn?(): void;
  /**
   * This computer's runner, for a Cortex page's Use this computer. Only a Cortex page may ask; it never gets the local
   * server's address or token.
   */
  getThisComputer?(): Promise<DesktopThisComputer>;
  /**
   * Makes this computer a runner of the Cortex on screen with a join code its page made (ADR 0031). The app asks the
   * user first in a dialog of its own that names the Cortex, and joins only that address, whatever the page says.
   */
  useThisComputer?(code: string): Promise<DesktopUseThisComputerResult>;
  /** Which of the two below the app offers now. All three are optional: a shell from before them has none. */
  getServerChoice?(): Promise<DesktopServerChoice>;
  /** Shows the app's own page that asks where the server runs, in place of the board. It has a way back. */
  chooseServer?(): void;
  /**
   * Switches the app to the address the server it shows moved to. The app asks the user first, in a dialog of its own that
   * names the address, and then replaces the page: only a refusal or a failure reaches it.
   */
  followMovedServer?(address: string): Promise<DesktopFollowResult>;
  /** Null where the app can't offer it: on Windows, or in a build from source. */
  getKeepConnected?(): Promise<DesktopKeepConnected | null>;
  /**
   * Starts switching it, and returns; `getKeepConnected` says how it goes. The app asks the user first, in a dialog of
   * its own, before it turns it on.
   */
  setKeepConnected?(on: boolean): void;
  /** Takes back a switch that is still downloading or waiting. */
  cancelKeepConnected?(): void;
  /** When the page got as far as each stage of its start, for the app's `start.log`. Sent once the board shows. */
  reportStart?(times: DesktopStartTimes): void;
}

/** When a page reached each stage of its start, in ms since the epoch; null for one it hasn't. */
export interface DesktopStartTimes {
  /** Its script and all it imports has run. */
  page: number | null;
  /** The list of boards has arrived. */
  boards: number | null;
  /** The board's tasks have arrived. */
  tasks: number | null;
  /** The first cards are on screen. */
  cards: number | null;
}

/**
 * The port of the board server from before Cortex served every board (`pnpm dev` and the desktop app ran it). Nothing
 * listens there now unless an older install still does, so a sandbox keeps off it too.
 */
export const DEFAULT_SERVER_PORT = 4317;
/** The Vite dev server's, in front of this computer's Cortex (`pnpm dev`). A sandbox never uses it. */
export const DEFAULT_WEB_PORT = 5317;
/**
 * A runner's port (docs/features/fleet.md), this computer's too, inside its Cortex. Not Cortex's, so the two run side by
 * side, and a runner beside an older install's board doesn't collide with it.
 */
export const DEFAULT_RUNNER_PORT = 4318;
/** This computer's Cortex's (`pnpm dev`, the desktop app, the service), and a cloud server's tried on a computer. */
export const DEFAULT_CORTEX_PORT = 4319;

/** What `pnpm sandbox --desktop` tells the shell about the sandbox it opens. */
export interface DesktopSandbox {
  /** The sandbox's throwaway home; the shell keeps its profile in here, so `pnpm sandbox stop` removes it. */
  home: string;
  /** The sandbox's Cortex, which the shell attaches to as this computer's. */
  serverPort: number;
  webPort: number;
  /** This computer's runner inside that Cortex, which the shell reads and joins as its own: a data dir in `home`. */
  runner: { home: string; port: number };
}

/** Env var that makes the shell a sandbox shell. Its value is `DesktopSandbox.home`. */
export const DESKTOP_SANDBOX_ENV = brandEnv("DESKTOP_SANDBOX");

type Env = Record<string, string | undefined>;

/**
 * The environment for a shell opened on a sandbox: attach to its Cortex, take its runner for this computer's and load its
 * Vite, with none of the user's own token, data dirs or run-as-node setting inherited.
 */
export function desktopSandboxEnv(base: Env, sandbox: DesktopSandbox): Env {
  const env: Env = { ...base };
  delete env[brandEnv("TOKEN")];
  delete env[brandEnv("HOME")];
  delete env[brandEnv("CORTEX_HOME")];
  // Terminals inside Electron apps (T3 Code, VS Code) export this, which would start Electron as plain Node.
  delete env.ELECTRON_RUN_AS_NODE;
  env[brandEnv("CORTEX_PORT")] = String(sandbox.serverPort);
  env[brandEnv("RUNNER_HOME")] = sandbox.runner.home;
  env[brandEnv("RUNNER_PORT")] = String(sandbox.runner.port);
  env[brandEnv("WEB_PORT")] = String(sandbox.webPort);
  env[brandEnv("DEV_URL")] = `http://127.0.0.1:${sandbox.webPort}/`;
  env[DESKTOP_SANDBOX_ENV] = sandbox.home;
  return env;
}

const normalizeDir = (p: string) => p.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();

function portOf(value: string | undefined, fallback: number): number {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port < 65_536 ? port : fallback;
}

/** The ports of this computer's own servers and Vite, and of an older install's board. */
const REAL_PORTS = [DEFAULT_SERVER_PORT, DEFAULT_WEB_PORT, DEFAULT_RUNNER_PORT, DEFAULT_CORTEX_PORT];

/**
 * Reads the sandbox the shell was opened on: null for a normal run, an error message when the environment would
 * point a sandbox shell at the user's real Cortex or runner (their ports or data dirs) or isn't a complete sandbox
 * setup. Each port is read where the shell reads it. The shell exits on an error instead of starting.
 */
export function readDesktopSandbox(env: Env, realHome: string): DesktopSandbox | { error: string } | null {
  const home = env[DESKTOP_SANDBOX_ENV];
  if (home === undefined) return null;
  const real = normalizeDir(realHome);
  // `~/.<id>`, and beside it the Cortex's and the runner's (`~/.<id>-cortex`, `~/.<id>-runner`).
  const realDirs = [real, `${real}-cortex`, `${real}-runner`];
  const isReal = (dir: string) => realDirs.some((r) => dir === r || dir.startsWith(`${r}/`));
  const dir = normalizeDir(home);
  if (!/^([a-z]:)?\//i.test(dir)) return { error: `the sandbox home ${home || "(empty)"} is not an absolute path` };
  if (isReal(dir)) return { error: `the sandbox home ${home || "(empty)"} is a real data dir` };
  const runnerHome = env[brandEnv("RUNNER_HOME")] ?? "";
  const runnerDir = normalizeDir(runnerHome);
  if (!runnerDir.startsWith(`${dir}/`) || isReal(runnerDir)) {
    return { error: `${brandEnv("RUNNER_HOME")} ${runnerHome || "(empty)"} must be in the sandbox home` };
  }
  const serverPort = portOf(env[brandEnv("CORTEX_PORT")], DEFAULT_CORTEX_PORT);
  const runnerPort = portOf(env[brandEnv("RUNNER_PORT")], DEFAULT_RUNNER_PORT);
  const webPort = portOf(/^http:\/\/127\.0\.0\.1:(\d+)(?:\/|$)/.exec(env[brandEnv("DEV_URL")] ?? "")?.[1], 0);
  if (!webPort) return { error: `${brandEnv("DEV_URL")} must be the sandbox's Vite on 127.0.0.1` };
  if ([serverPort, runnerPort, webPort].some((port) => REAL_PORTS.includes(port))) {
    return { error: `the sandbox is on a real server's port (${REAL_PORTS.join(", ")})` };
  }
  return { home, serverPort, webPort, runner: { home: runnerHome, port: runnerPort } };
}
