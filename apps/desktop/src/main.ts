import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BRAND,
  BRAND_REPOSITORY,
  HOSTING_GUIDE_URL,
  boardFileName,
  JOIN_CODES_PATH,
  NewJoinCode,
  brandEnv,
  readDesktopSandbox,
  SIGN_OUT_PATH,
  type DesktopBadge,
  type DesktopBoardChoice,
  type DesktopBoardGroup,
  type DesktopBoards,
  type DesktopCortexAddressResult,
  type DesktopNotification,
  type DesktopServer,
  type DesktopSignInStatus,
  type DesktopUpdateState,
  type DesktopWhatsNew,
} from "@repo/contracts";
import {
  BrowserWindow,
  Menu,
  type MenuItem,
  type MenuItemConstructorOptions,
  Notification,
  Tray,
  app,
  clipboard,
  dialog,
  ipcMain,
  nativeImage,
  nativeTheme,
  net,
  session,
  shell,
} from "electron";
import { TRAY_ICON_STYLES, readPrefs, writePrefs, type DesktopPrefs, type TrayIconStyle } from "./desktopPrefs.ts";
import { checkCortexAddress, cortexSignedIn, reachCortex, readBoards, type ServerFetch } from "./boardServers.ts";
import {
  SERVER_LABELS,
  boardPageUrl,
  choiceOfUrl,
  cortexAuthPage as cortexAuthPageOf,
  fromBoardOnScreen,
  groupNote,
  isShown,
  mcpAddress,
  originFor,
  resolveChoice,
  sameChoice,
  shownName,
} from "./boards.logic.ts";
import { signInThroughBrowser, type BrowserSignIn } from "./cortexSignIn.ts";
import { appIcon, menuIcon, trayIcon } from "./icon.ts";
import {
  BOARDS_CHANNEL,
  CANCEL_CORTEX_SIGN_IN_CHANNEL,
  CHECK_FOR_UPDATES_CHANNEL,
  GET_BOARDS_CHANNEL,
  SET_CORTEX_ADDRESS_CHANNEL,
  SHOW_BOARD_CHANNEL,
  SIGN_IN_TO_CORTEX_CHANNEL,
  SIGN_OUT_OF_CORTEX_CHANNEL,
  GET_THIS_COMPUTER_CHANNEL,
  USE_THIS_COMPUTER_CHANNEL,
  DISMISS_WHATS_NEW_CHANNEL,
  GET_UPDATE_STATE_CHANNEL,
  GET_WHATS_NEW_CHANNEL,
  INSTALL_UPDATE_CHANNEL,
  LIST_RELEASES_CHANNEL,
  NOTIFICATION_CLICK_CHANNEL,
  NOTIFY_CHANNEL,
  OPEN_RELEASE_NOTES_CHANNEL,
  SET_AUTO_CHECK_UPDATES_CHANNEL,
  SET_BACKGROUND_CHANNEL,
  SET_BADGE_CHANNEL,
  SET_INSIDERS_CHANNEL,
  SET_SHOW_RELEASE_NOTES_CHANNEL,
  SET_THEME_CHANNEL,
  UPDATE_STATE_CHANNEL,
} from "./ipc.ts";
import { loginItem } from "./loginItem.ts";
import { ServerStartError, connectServer, runBundleCommand, type BoardServer, type ServerOptions } from "./server.ts";
import { localCortexUrl, managedServer, runnerPlace, serviceHandover, type DesktopSetup } from "./localServer.logic.ts";
import { forgetMovedServer, movedServer, serviceRuns } from "./service.ts";
import { createOwnRunner } from "./ownRunner.ts";
import {
  allowSubFrameNavigation,
  appUpdateRepo,
  decideNavigation,
  decideRedirect,
  dismissedPrefs,
  initialUpdateState,
  insidersChoice,
  isDesktopTheme,
  noticeFeedUrl,
  noticeVia,
  parseBackgroundColor,
  parseDesktopBadge,
  parseDesktopBoardChoice,
  parseDesktopNotification,
  pendingWhatsNew,
  shouldClearCache,
  updateMenuItem,
  updateMode,
  updateNotification,
} from "./shell.logic.ts";
import { ReleaseFeed, fetchGitHubReleases } from "./releases.ts";
import { shellActionOf, shellFormAddress, shellPageUrl, type ShellAction, type ShellPage } from "./shellPage.logic.ts";
import { createThisComputer } from "./thisComputer.ts";
import { syncTitleBar, titleBarOptions } from "./titleBar.ts";
import { Updater } from "./updater.ts";

const port = parsePort(process.env[brandEnv("PORT")]);
/** Set by `pnpm desktop`: load the Vite dev server and attach to the API server `pnpm dev` runs. */
const devUrl = app.isPackaged ? null : (process.env[brandEnv("DEV_URL")] ?? null);
/** Bearer token the server enforces when set; the board picks it up from the URL hash. */
const token = process.env[brandEnv("TOKEN")] || null;
/** Passed by the login item so a start at login stays in the tray. */
const HIDDEN_ARG = "--hidden";

// `pnpm sandbox --desktop` opens the shell on the sandbox. It must never point at the real board, so a setup
// that would is refused before anything else runs.
const sandbox = app.isPackaged ? null : readDesktopSandbox(process.env, join(homedir(), `.${BRAND.id}`));
if (sandbox && "error" in sandbox) {
  console.error(`[${BRAND.id}] refusing to open the desktop sandbox: ${sandbox.error}`);
  process.exit(1);
}
/** What the window, tray and notifications call the app; a sandbox shell says so. */
const productName = sandbox ? `${BRAND.name} Sandbox` : BRAND.name;

// Before anything reads app paths: userData, logs and the single-instance lock live under the app name.
// Dev builds get their own, so `pnpm desktop` doesn't hand off to an installed copy that's running.
app.setName(app.isPackaged ? BRAND.name : sandbox ? productName : `${BRAND.name} Dev`);
// The sandbox shell's profile and lock live in the sandbox's throwaway home, so it runs beside the real app
// (and other worktrees' sandboxes) and `pnpm sandbox stop` removes what it wrote.
if (sandbox) app.setPath("userData", join(sandbox.home, "desktop"));

const here = fileURLToPath(new URL(".", import.meta.url));
const bundle = app.isPackaged
  ? join(process.resourcesPath, "server", "server.mjs")
  : join(here, "../../server/dist/server.mjs");
const webDist = app.isPackaged ? join(process.resourcesPath, "web") : null;

/**
 * The process of this computer's that the app looks after (docs/features/desktop.md#where-the-server-runs): the old board, this
 * computer's Cortex, or this computer's runner alone, as `serverSetup` says. Null while none runs.
 */
let server: BoardServer | null = null;
/** What `server` was started for; another choice stops it first. */
let serverSetup: DesktopSetup | null = null;
let window: BrowserWindow | null = null;
let tray: Tray | null = null;
let quitting = false;
/** Whether this shell runs the server itself (not attached to `pnpm dev`'s), so it may restart it. */
let ownsServer = false;
/** The owned server stopping for an update install, which a quit meanwhile waits for. */
let stopping: Promise<void> | null = null;
/** The server restart in progress, if any; `server` is null meanwhile. */
let restart: Promise<void> | null = null;
/** What the shell remembers about itself, read once the profile path is final. */
let prefs = readPrefs(app.getPath("userData"));
/** The unread count the page last reported, kept to restyle a window created later. */
let badge: DesktopBadge = { count: 0, description: "", overlay: null };
/** Shown notifications, held until they close: Electron drops the click handler of one that is garbage collected. */
const toasts = new Set<Notification>();
/** The shown notifications that came from the board on screen, not the shell's own (an update). */
const boardToasts = new WeakSet<Notification>();
const MAX_SHOWN = 50;
/** Tray clicks and second launches before the server is ready; the window opens once it is. */
let showRequested = false;
/** The board's theme background, reported by the page; null until it does (the default theme's is used). */
let pageBackground: string | null = null;

/**
 * The board the window shows, or shows once it can, on this computer or on Cortex
 * (docs/features/desktop.md#boards-on-a-cortex). The bridge and every IPC check answer only that board's pages.
 */
let shown: DesktopBoardChoice = prefs.shown;
/** The app's own page on screen in place of the board (`shellPage.logic.ts`); null while a board is. */
let shellPage: ShellPage | null = null;
/** Why this computer's server isn't running: it didn't start, or stopped. Null while it runs or is starting. */
let localProblem: string | null = null;
const emptyGroup = (of: DesktopServer, status: DesktopBoardGroup["status"], error: string | null = null) =>
  ({ server: of, status, boards: [], error }) satisfies DesktopBoardGroup;
/** Both servers' boards as last read, for the tray and Settings. */
let groups: Record<DesktopServer, DesktopBoardGroup> = {
  local: emptyGroup("local", "loading"),
  cortex: emptyGroup("cortex", prefs.cortexUrl ? "loading" : "not-set"),
};
/** How signing in to Cortex through the browser goes. */
let signIn: { status: DesktopSignInStatus; error: string | null } = { status: "idle", error: null };
let pendingSignIn: BrowserSignIn | null = null;
const NO_BADGE: DesktopBadge = { count: 0, description: "", overlay: null };

/**
 * Where the server runs, as the first run chose; null until it has. `pnpm desktop` and the sandbox shell stay on the
 * board role (`pnpm dev` runs it) until moving a board into Cortex exists (#399).
 */
const chosenSetup = (): DesktopSetup | null => (devUrl !== null ? "board" : prefs.setup);

/** The data dir of this computer's board from before Cortex, when it holds one: the first run says so. */
function findOldBoard(): string | null {
  if (devUrl !== null) return null;
  const dir = process.env[brandEnv("HOME")] || join(homedir(), `.${BRAND.id}`);
  return existsSync(join(dir, "data.sqlite")) ? dir : null;
}
const oldBoard = findOldBoard();

/**
 * Which process the app looks after: the chosen one's, or until there is a choice the old board's, so nothing that used
 * it (agents' MCP among them) stops before the user has chosen.
 */
const runningSetup = (): DesktopSetup | null => chosenSetup() ?? (oldBoard ? "board" : null);
/** Whether the app shows this computer's old board beside Cortex, as it did before the first run. */
const boardMode = () => runningSetup() === "board";

/** This computer's runner: the one inside this computer's Cortex, or the one the app runs alone for a Cortex elsewhere. */
const runner = runnerPlace(process.env, homedir());

/** Off in dev and sandbox shells and builds from source; see `updateMode`. */
const updates = updateMode({
  packaged: app.isPackaged,
  sandbox: sandbox !== null,
  platform: process.platform,
  appImage: process.env.APPIMAGE,
  version: BRAND.version,
});

const whatsNew = pendingWhatsNew(prefs, BRAND.version, updates.mode);
// A fresh install, a downgrade or an update with the notes off: this version counts as seen from the start.
if (whatsNew.record) savePrefs({ ...prefs, lastSeenVersion: BRAND.version }, "release notes version");
/**
 * The version the user last saw, while this launch's release notes are still to be shown: the page opens the dialog
 * when it loads, until it is closed. A sandbox shell can fake an update from an older version to try the dialog
 * (`<PREFIX>_WHATS_NEW_SINCE=0.11.0 pnpm sandbox --desktop`); its updates are off, so nothing else would open it.
 */
let whatsNewSince: string | null = (sandbox ? process.env[brandEnv("WHATS_NEW_SINCE")] : undefined) || whatsNew.since;

/** Electron's `net.fetch`, so update checks and release notes go through the system proxy like the rest of the app. */
const netFetch: typeof globalThis.fetch = (input, init) => net.fetch(input instanceof URL ? input.href : input, init);

const releaseFeed = new ReleaseFeed({
  repo: BRAND_REPOSITORY,
  currentVersion: BRAND.version,
  insiders: () => updater.state.insiders,
  fetch: netFetch,
});

/** electron-builder's .deb and .rpm name themselves in `resources/package-type`; the tarball has none. */
function packageType(): string | null {
  try {
    return readFileSync(join(process.resourcesPath, "package-type"), "utf8").trim() || null;
  } catch {
    return null;
  }
}

/** `resources/app-update.yml`, written by electron-builder from package.ts's publish config. */
function appUpdateConfig(): string | null {
  try {
    return readFileSync(join(process.resourcesPath, "app-update.yml"), "utf8");
  } catch {
    return null;
  }
}

const installedPackageType = packageType();
const via =
  updates.mode === "notice-only"
    ? noticeVia(
        installedPackageType,
        // The Arch packages install the tarball in /opt/<id>; a tarball unpacked anywhere else is a download.
        existsSync("/usr/bin/pacman") && process.execPath.startsWith(`/opt/${BRAND.id}/`),
      )
    : null;
const updater = new Updater({
  initial: initialUpdateState(
    updates,
    BRAND.version,
    prefs.autoCheckUpdates,
    via,
    insidersChoice(via, installedPackageType, prefs.insiders),
  ),
  repo: BRAND_REPOSITORY,
  noticeFeed: updates.mode === "notice-only" ? noticeFeedUrl(appUpdateConfig()) : null,
  feedRepo: appUpdateRepo(appUpdateConfig(), BRAND_REPOSITORY),
  // The newest few are enough to find the newest release.
  listReleases: (repo) => fetchGitHubReleases(repo, netFetch, 30),
  fetch: netFetch,
  onChange: onUpdateState,
});

function parsePort(value: string | undefined): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 && parsed < 65_536 ? parsed : 4317;
}

/** Where this computer's board pages load from: Vite in dev, the server otherwise. */
function boardUrl(): string {
  return devUrl ?? server?.url ?? `http://127.0.0.1:${port}`;
}

/** The local server's token, for its own addresses only: never one of Cortex's. */
function withToken(url: string, form: "hash" | "query"): string {
  if (!token) return url;
  const value = encodeURIComponent(token);
  return form === "hash" ? `${url.endsWith("/") ? url : `${url}/`}#token=${value}` : `${url}?token=${value}`;
}

const origins = () => ({ local: boardMode() ? boardUrl() : null, cortex: prefs.cortexUrl });

/** The origin of the server whose board is on screen; what navigation and IPC checks are made against. */
function shownOrigin(): string {
  return originFor(shown.server, origins()) ?? boardUrl();
}

function openExternally(url: string): void {
  if (decideNavigation(url, shownOrigin()) === "external") void shell.openExternal(url);
}

/** This computer's server, with its token when it has one. */
const localFetch: ServerFetch = (url, init) =>
  netFetch(url, {
    ...init,
    credentials: "omit",
    headers: { ...(init?.headers as Record<string, string>), ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
/** Cortex, as the window would ask it: with the app's session cookie, and never the local token. */
const cortexFetch: ServerFetch = (url, init) => session.defaultSession.fetch(url, { ...init, credentials: "include" });
/** Anything else: no cookie, no token. */
const plainFetch: ServerFetch = (url, init) => netFetch(url, { ...init, credentials: "omit" });

/** The variables a command of the bundle needs to act on this computer's runner: its data dir and port. */
const runnerEnv = () => ({ [brandEnv("HOME")]: runner.home, [brandEnv("PORT")]: String(runner.port) });

/** This computer's runner when the app shows a Cortex: inside this computer's Cortex, or the app's own (ownRunner.ts). */
const ownRunner = createOwnRunner({
  url: () => {
    if (!server) return null;
    return serverSetup === "elsewhere" ? server.url : `http://127.0.0.1:${runner.port}`;
  },
  problem: () => localProblem,
  fetch: localFetch,
  instanceId: () => {
    try {
      return readFileSync(join(runner.home, "instance-id"), "utf8").trim() || null;
    } catch {
      return null;
    }
  },
  connect: (args) => runBundleCommand(bundle, ["connect", ...args], runnerEnv()),
  ownCortexUrl: localCortexUrl(process.env),
});

/** Use this computer, for a Cortex page: the question is the app's own dialog, never the page's. */
const thisComputer = createThisComputer({
  backend: () => (boardMode() ? null : ownRunner),
  localUrl: () => (boardMode() ? (server?.url ?? null) : null),
  localProblem: () => localProblem,
  fetch: localFetch,
  cortexUrl: () => prefs.cortexUrl,
  async ask({ message, detail, confirm }) {
    const options: Electron.MessageBoxOptions = {
      type: "question",
      title: productName,
      message,
      detail,
      buttons: [confirm, "Cancel"],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    };
    const { response } = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
    return response === 0;
  },
});

function createWindow(show: boolean): BrowserWindow {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 720,
    minHeight: 480,
    show: false,
    title: productName,
    icon: appIcon(),
    autoHideMenuBar: true,
    ...titleBarOptions(nativeTheme.shouldUseDarkColors, pageBackground),
    // The preload (and its desktopBridge) runs in the top frame only; sub-frames are agents' sandboxed art.
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegrationInSubFrames: false,
      preload: join(here, "preload.cjs"),
    },
  });
  if (show) win.once("ready-to-show", () => win.show());
  // Restyling the overlay before the window's first show leaves the page's
  // navigator.windowControlsOverlay stuck at visible=false (Electron 44), so the board would lay out
  // as if there were no title bar. The page reports its theme while loading, so apply it on show.
  win.on("show", () => syncTitleBar(win, nativeTheme.shouldUseDarkColors, pageBackground));
  // The page sets the title; keep "Sandbox" on it so the taskbar and Alt+Tab tell the two shells apart.
  if (sandbox) {
    win.on("page-title-updated", (event, title) => {
      event.preventDefault();
      win.setTitle(`${title} - Sandbox`);
    });
  }
  win.once("ready-to-show", () => applyWindowBadge(win));
  // Closing hides to the tray so the MCP endpoint stays up for agents.
  win.on("close", (event) => {
    if (quitting) return;
    event.preventDefault();
    win.hide();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (shellPage === null && decideNavigation(url, shownOrigin()) === "allow") void win.loadURL(url);
    else openExternally(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    // The app's own pages: their buttons are links that never load.
    const action = shellPage ? shellActionOf(url) : null;
    if (action) {
      event.preventDefault();
      void runShellAction(action, url);
      return;
    }
    // Cortex's sign-in never opens in here, where a passkey may not work: the app signs in through the browser.
    const auth = cortexAuthPage(url);
    if (auth) {
      event.preventDefault();
      showSignInPage(auth);
      return;
    }
    if (decideNavigation(url, shownOrigin()) === "allow") return;
    event.preventDefault();
    openExternally(url);
  });
  // A server's redirect is checked like a navigation (decideRedirect). Signing out on a Cortex page posts there and is
  // sent on to its signed-out page, which the app shows instead.
  win.webContents.on("will-redirect", (event) => {
    const auth = event.isMainFrame ? cortexAuthPage(event.url) : null;
    if (auth) {
      event.preventDefault();
      showSignInPage(auth);
      return;
    }
    if (decideRedirect(event.url, event.isMainFrame, shownOrigin()) === "allow") return;
    event.preventDefault();
    if (event.isMainFrame) openExternally(event.url);
  });
  win.webContents.on("did-navigate", (_event, url) => onNavigated(url));
  win.webContents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
    if (isMainFrame) onNavigated(url);
  });
  win.webContents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
    // -3 is a load that was replaced by another, which isn't a failure.
    if (!isMainFrame || code === -3 || shown.server !== "cortex" || choiceOfUrl(url, origins())?.server !== "cortex") {
      return;
    }
    showShellPage({ kind: "unreachable", cortexUrl: prefs.cortexUrl!, error: description, hasLocal: boardMode() });
  });
  // The board never uses WebRTC, which CSP doesn't cover; this keeps a piece of art that gets hold of it off UDP.
  win.webContents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  // will-navigate only sees the top frame. A sub-frame stays on its srcdoc, and is never handed to the OS either.
  win.webContents.on("will-frame-navigate", (event) => {
    if (!event.isMainFrame && !allowSubFrameNavigation(event.url)) event.preventDefault();
  });
  return win;
}

/** Windows has no numeric badge, only an overlay image the page drew; macOS and Linux take the count itself. */
function applyWindowBadge(win: BrowserWindow): void {
  if (win.isDestroyed() || process.platform !== "win32") return;
  const overlay = badge.count > 0 && badge.overlay ? nativeImage.createFromDataURL(badge.overlay) : null;
  win.setOverlayIcon(overlay, overlay ? badge.description : "");
}

function applyBadge(next: DesktopBadge): void {
  badge = next;
  if (window) applyWindowBadge(window);
  if (process.platform !== "win32") app.setBadgeCount(next.count);
  tray?.setImage(trayIcon(prefs.trayIcon, next.count > 0));
  tray?.setToolTip(next.count > 0 ? `${productName}: ${next.description}` : trayToolTip());
}

/**
 * Pop-ups and the unread count come from the board on screen only: when another is shown, the last one's go, so a click
 * never opens a task of a board that isn't there. The new page reports its own count as it loads.
 */
function forgetBoardSignals(): void {
  applyBadge(NO_BADGE);
  for (const toast of toasts) {
    if (boardToasts.has(toast)) toast.close();
  }
}

/** What the list shows the page asking: only this computer's pages may change the Cortex address. */
function boardsState(fromLocal: boolean): DesktopBoards {
  return {
    shown,
    cortexUrl: prefs.cortexUrl,
    // One Cortex once the first run chose one; the old board is listed beside it only while the app runs that.
    groups: shownGroups(),
    signIn,
    canChangeCortex: fromLocal && boardMode(),
  };
}

const shownGroups = (): DesktopBoardGroup[] => (boardMode() ? [groups.local, groups.cortex] : [groups.cortex]);

/** Tells the page and the tray that the list, the board on screen or the sign-in changed. */
function publishBoards(): void {
  window?.webContents.send(BOARDS_CHANNEL, boardsState(shellPage === null && shown.server === "local"));
  refreshTrayMenu();
}

function remember(choice: DesktopBoardChoice): void {
  shown = choice;
  if (!sameChoice(prefs.shown, choice)) savePrefs({ ...prefs, shown: choice }, "board shown");
}

let refreshing: Promise<void> | null = null;

/** Reads both servers' boards again. A board deleted while shown is forgotten, so a restart opens its server's default. */
function refreshBoards(): Promise<void> {
  refreshing ??= (async () => {
    const cortexUrl = prefs.cortexUrl;
    const [local, cortex] = await Promise.all([
      server && serverSetup === "board"
        ? readBoards("local", server.url, localFetch, shown.server === "local" ? shown.board : null)
        : emptyGroup("local", localProblem ? "stopped" : "loading", localProblem),
      cortexUrl
        ? readBoards("cortex", cortexUrl, cortexFetch, shown.server === "cortex" ? shown.board : null)
        : emptyGroup("cortex", "not-set"),
    ]);
    // The address changed while it asked: the next refresh reads the new one.
    if (cortexUrl !== prefs.cortexUrl) return;
    groups = { local, cortex };
    const resolved = resolveChoice(shown, groups[shown.server]);
    if (!sameChoice(resolved, prefs.shown)) savePrefs({ ...prefs, shown: resolved }, "board shown");
    publishBoards();
  })().finally(() => (refreshing = null));
  return refreshing;
}

/** Bumped by every load, so a slow check for an older one doesn't replace what is on screen. */
let loads = 0;

/** Switches the window to a board. The pop-ups and the unread count were the last board's, so they go. */
async function showBoard(choice: DesktopBoardChoice): Promise<void> {
  if (choice.server === "cortex" && !prefs.cortexUrl) return;
  // There is no board on this computer once a Cortex was chosen.
  if (choice.server === "local" && !boardMode()) return;
  if (!sameChoice(choice, shown)) forgetBoardSignals();
  remember(choice);
  await loadShown();
}

/**
 * Loads the board on screen, or the app's page that says why it can't: Cortex unreachable or not signed in to, or this
 * computer's server not running. This computer's board waits while its server starts; `start` loads it then.
 */
async function loadShown(): Promise<void> {
  const load = ++loads;
  const win = window;
  if (!win) return;
  publishBoards();
  // The first run until a choice is made, staying on its address step if that is on screen.
  if (chosenSetup() === null) {
    const onFirstRun = ["first-run", "cortex-address", "old-boards-export"].includes(shellPage?.kind ?? "");
    if (!onFirstRun) showShellPage(firstRunPage());
    return;
  }
  // This computer's Cortex shows once it answers; until then, that it is starting or why it didn't.
  if (runningSetup() === "this-computer" && !server) {
    showShellPage(
      localProblem ? { kind: "cortex-stopped", error: localProblem, canRestart: true } : { kind: "cortex-starting" },
    );
    return;
  }
  if (shown.server === "local") {
    if (!server) {
      if (localProblem) showShellPage(localStoppedPage());
      return;
    }
    shellPage = null;
    void win.loadURL(withToken(boardPageUrl(originFor("local", origins())!, shown.board), "hash"));
    void refreshBoards();
    return;
  }
  const cortexUrl = prefs.cortexUrl;
  if (!cortexUrl) return;
  const reach = await reachCortex(cortexUrl, plainFetch);
  if (load !== loads) return;
  if (!reach.ok) {
    groups = { ...groups, cortex: emptyGroup("cortex", "unreachable", reach.error) };
    showShellPage({ kind: "unreachable", cortexUrl, error: reach.error, hasLocal: boardMode() });
    return;
  }
  const signedIn = await cortexSignedIn(cortexUrl, cortexFetch);
  if (load !== loads) return;
  if (signedIn === "no") {
    showShellPage({ kind: "sign-in", cortexUrl, status: signIn.status, error: signIn.error, hasLocal: boardMode() });
    void refreshBoards();
    return;
  }
  if (signedIn === "unreachable") {
    showShellPage({ kind: "unreachable", cortexUrl, error: null, hasLocal: boardMode() });
    return;
  }
  shellPage = null;
  void win.loadURL(boardPageUrl(cortexUrl, shown.board));
  void refreshBoards();
}

/** A page of the window loaded: the board it is, if it is one, is now the one on screen. */
function onNavigated(url: string): void {
  const choice = choiceOfUrl(url, origins());
  if (!choice || choice.server !== shown.server) return;
  shellPage = null;
  if (!sameChoice(choice, shown)) {
    forgetBoardSignals();
    remember(choice);
  }
  publishBoards();
}

function showShellPage(page: ShellPage): void {
  shellPage = page;
  forgetBoardSignals();
  void window?.loadURL(shellPageUrl(page, productName));
  publishBoards();
}

const localStoppedPage = (): ShellPage => ({
  kind: "local-stopped",
  error: localProblem,
  canRestart: devUrl === null,
  hasCortex: prefs.cortexUrl !== null,
});

/** A page of Cortex's sign-in, which the app shows its own page for (`cortexAuthPage` in boards.logic.ts). */
const cortexAuthPage = (url: string) => cortexAuthPageOf(url, prefs.cortexUrl, shellPage === null);

function showSignInPage(why: "sign-in" | "signed-out"): void {
  const cortexUrl = prefs.cortexUrl;
  if (!cortexUrl) return;
  const status = signIn.status === "idle" && why === "signed-out" ? "signed-out" : signIn.status;
  showShellPage({ kind: "sign-in", cortexUrl, status, error: signIn.error, hasLocal: boardMode() });
}

const firstRunPage = (): Extract<ShellPage, { kind: "first-run" }> => {
  const chosen = chosenSetup();
  // With the old board kept, Keep using it is the way back already.
  const back = chosen !== null && !(chosen === "board" && oldBoard !== null);
  return { kind: "first-run", oldBoard, platform: process.platform, back };
};

/** A choice under way: a second click while it runs would start the server twice and lose the app's hold on one. */
let choosing = false;

async function oneChoice(choose: () => Promise<void>): Promise<void> {
  if (choosing) return;
  choosing = true;
  try {
    await choose();
  } finally {
    choosing = false;
  }
}

async function runShellAction(action: ShellAction, url: string): Promise<void> {
  switch (action) {
    case "choose-this-computer":
      return oneChoice(chooseThisComputer);
    case "choose-cloud":
    case "choose-elsewhere":
      return showShellPage({
        kind: "cortex-address",
        cloud: action === "choose-cloud",
        address: "",
        error: null,
        checking: false,
      });
    case "connect":
      return oneChoice(() => chooseElsewhere(shellFormAddress(url) ?? ""));
    case "choose-again":
      return showShellPage(firstRunPage());
    case "keep-board":
      return oneChoice(keepBoard);
    case "export-old-boards":
      return oneChoice(exportOldBoards);
    case "show-old-boards-file":
      if (shellPage?.kind === "old-boards-export") shell.showItemInFolder(shellPage.file);
      return;
    case "open-hosting-guide":
      if (HOSTING_GUIDE_URL) void shell.openExternal(HOSTING_GUIDE_URL);
      return;
    case "retry":
      return loadShown();
    case "show-local":
      return showBoard({ server: "local", board: null });
    case "show-cortex":
      return showBoard({ server: "cortex", board: null });
    case "sign-in":
      return startSignIn();
    case "cancel-sign-in":
      return cancelSignIn();
    case "restart-server":
      return startLocalAgain();
    case "open-logs":
      void shell.openPath(app.getPath("logs"));
  }
}

function setSignIn(status: DesktopSignInStatus, error: string | null = null): void {
  signIn = { status, error };
  if (shellPage?.kind === "sign-in") showShellPage({ ...shellPage, status, error });
  else publishBoards();
}

/**
 * Signs the app in to Cortex through the browser (ADR 0036). Asked again while it waits, it opens the browser at the same
 * question. Once in, the session cookie goes into the window's own cookies and Cortex's board opens.
 */
async function startSignIn(): Promise<void> {
  const cortexUrl = prefs.cortexUrl;
  if (!cortexUrl) return;
  if (pendingSignIn) {
    void shell.openExternal(pendingSignIn.url);
    return;
  }
  setSignIn("waiting");
  let attempt: BrowserSignIn;
  try {
    attempt = await signInThroughBrowser({
      cortexUrl,
      computer: hostname(),
      appName: productName,
      openBrowser: (url) => void shell.openExternal(url),
      fetch: plainFetch,
    });
  } catch (error) {
    setSignIn("failed", `The app couldn't listen for the browser's answer (${messageOf(error)}).`);
    return;
  }
  pendingSignIn = attempt;
  const outcome = await attempt.done;
  if (pendingSignIn === attempt) pendingSignIn = null;
  // The address was changed meanwhile: this sign-in was for the old one.
  if (prefs.cortexUrl !== cortexUrl) return;
  if (outcome.status !== "signed-in") {
    setSignIn(outcome.status, outcome.status === "failed" ? outcome.error : null);
    return;
  }
  const { cookie } = outcome.session;
  try {
    await session.defaultSession.cookies.set({
      url: `${cortexUrl}/`,
      name: cookie.name,
      value: cookie.value,
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "lax",
      expirationDate: Date.parse(cookie.expiresAt) / 1000,
    });
  } catch (error) {
    setSignIn("failed", `The app couldn't keep its session (${messageOf(error)}).`);
    return;
  }
  setSignIn("idle");
  showWindow();
  await showBoard(shown.server === "cortex" ? shown : { server: "cortex", board: null });
  // A Cortex elsewhere: this computer's runner joins it now that the app may ask it for a code.
  void joinChosenCortex();
}

function cancelSignIn(): void {
  // `done` settles as cancelled, which startSignIn then shows.
  pendingSignIn?.cancel();
}

/** Signs the app out of Cortex: its session is revoked there, and its cookie dropped here either way. */
async function signOutOfCortex(cortexUrl: string): Promise<void> {
  await endCortexSession(cortexUrl);
  if (shown.server === "cortex") await loadShown();
  else void refreshBoards();
}

/** Revokes the app's session on a Cortex and drops its cookie, without showing anything else. */
async function endCortexSession(cortexUrl: string): Promise<void> {
  pendingSignIn?.cancel();
  try {
    // A write with the session cookie must say where it came from (publicGuard.ts).
    await cortexFetch(`${cortexUrl}${SIGN_OUT_PATH}`, {
      method: "POST",
      headers: { origin: cortexUrl },
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
    });
  } catch (error) {
    console.error(`[${BRAND.id}] could not sign out of Cortex:`, error);
  }
  await session.defaultSession.clearStorageData({ origin: cortexUrl, storages: ["cookies"] });
  signIn = { status: "idle", error: null };
}

/**
 * Stops the process the app looks after when it was started for another choice than `next`, so the next one can start.
 * One the app only attached to (the service's, or `pnpm dev`'s) isn't the app's to stop, and stays.
 */
async function leaveServer(next: DesktopSetup): Promise<void> {
  // A restart or start-again under way has no `server` yet: let it finish, then leave what it started.
  if (restart) await restart;
  if (!server || serverSetup === next) return;
  const old = server;
  server = null;
  serverSetup = null;
  ownsServer = false;
  localProblem = null;
  if (old?.owned) await old.stop();
}

/** Saves where the server runs and the Cortex the app shows, and shows that Cortex's default board next. */
async function settleOn(setup: DesktopSetup, cortexUrl: string): Promise<void> {
  if (prefs.cortexUrl && prefs.cortexUrl !== cortexUrl) await endCortexSession(prefs.cortexUrl);
  shown = { server: "cortex", board: null };
  savePrefs({ ...prefs, setup, cortexUrl, shown }, "choice of where the server runs");
  groups = { local: emptyGroup("local", "loading"), cortex: emptyGroup("cortex", "loading") };
  signIn = { status: "idle", error: null };
}

/** While a new choice of where the server runs is being made (switchTo). */
let switchingSetup = false;

/**
 * Moves off the current choice onto `setup`, in this order: this computer's runner stops working for the Cortex
 * elsewhere the user is leaving, so the next one gets it (a machine serves one Cortex); the server the app started for
 * the old choice stops; then the background service, where it is installed, runs what the choice needs on the runner's
 * home, which is free by then, rather than something beside it; and last the choice is saved.
 */
async function switchTo(setup: DesktopSetup, cortexUrl: string): Promise<void> {
  // Until the choice is saved, prefs still name the Cortex being left: a join queued meanwhile (a sign-in finishing,
  // the runner starting) would join the runner back to it, so joins wait it out, and the new choice asks for its own.
  switchingSetup = true;
  try {
    // From the saved choice, not the running server: a runner that crashed or didn't start still has its connection file.
    const leaving = chosenSetup() === "elsewhere" ? prefs.cortexUrl : null;
    if (leaving && leaving !== cortexUrl) {
      // A join under way finishes first, so leaving sees the connection it made.
      await joining;
      const problem = await ownRunner.leaveCortex(leaving);
      if (problem) console.warn(`[${BRAND.id}] this computer's runner didn't leave ${leaving}: ${problem}`);
    }
    await leaveServer(setup);
    await handOverService(setup);
    await settleOn(setup, cortexUrl);
  } finally {
    switchingSetup = false;
  }
}

/**
 * This computer's runner works for another server (joined with `connect`, or Use this computer, before this version):
 * its Cortex here would start no runner beside that, so the user decides, as `setup this-machine` makes them. False
 * leaves everything as it was.
 */
async function takeRunnerBack(url: string): Promise<boolean> {
  const options: Electron.MessageBoxOptions = {
    type: "question",
    title: productName,
    message: "This computer runs tasks for another server",
    detail:
      `A computer runs tasks for one server. To run Cortex here, this computer stops working for ${url}; ` +
      "remove it from that server's machines afterwards. Nothing on that server is deleted.",
    buttons: ["Stop and run Cortex here", "Cancel"],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  };
  const { response } = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
  if (response !== 0) return false;
  const problem = await ownRunner.leaveCortex(url);
  if (!problem) return true;
  showShellPage({ ...firstRunPage(), refused: `This computer's runner didn't stop working for ${url}: ${problem}` });
  return false;
}

/** Runs what the background service, where it is installed, needs for `setup` (serviceHandover). */
async function handOverService(setup: DesktopSetup): Promise<void> {
  for (const args of serviceHandover(setup, (part) => serviceRuns(part))) {
    const { code, output } = await runBundleCommand(bundle, args, runnerEnv());
    if (code !== 0) console.warn(`[${BRAND.id}] \`${args.join(" ")}\` failed: ${output.trim()}`);
  }
}

/** This computer: start its Cortex, with this computer's runner inside it, and open it with no more questions. */
async function chooseThisComputer(): Promise<void> {
  const leaving = chosenSetup() === "elsewhere" ? prefs.cortexUrl : null;
  const elsewhere = await ownRunner.worksElsewhere(leaving);
  if (elsewhere && !(await takeRunnerBack(elsewhere))) return;
  await switchTo("this-computer", localCortexUrl(process.env));
  forgetBoardSignals();
  showShellPage({ kind: "cortex-starting" });
  await startLocal();
  await loadShown();
}

/** A Cortex elsewhere: check the address, keep it, start this computer's runner and go on to sign in. */
async function chooseElsewhere(address: string): Promise<void> {
  const cloud = shellPage?.kind === "cortex-address" && shellPage.cloud;
  const asked = { kind: "cortex-address", cloud, address, error: null, checking: false } as const;
  showShellPage({ ...asked, checking: true });
  const checked = await checkCortexAddress(address, plainFetch);
  let error = checked.ok ? null : checked.error;
  if (checked.ok && checked.url === localCortexUrl(process.env)) {
    error = "That is this computer's own Cortex: choose This computer for it.";
  }
  if (!checked.ok || error) {
    showShellPage({ ...asked, error });
    return;
  }
  await switchTo("elsewhere", checked.url);
  // The runner doesn't hold up signing in: it joins once both are done (joinChosenCortex).
  void startLocal().then(() => joinChosenCortex());
  await loadShown();
}

/** An export of the old boards can take a while: every board's history and images, read and written once. */
const EXPORT_TIMEOUT_MS = 60 * 60_000;

/**
 * Writes the old board server's boards to a board file for a Cortex elsewhere (#410), with the server's own
 * `old-boards export`, which reads the folder and never changes it. The app's old board server stops while it reads, as
 * the reader refuses a folder whose server runs, and starts again after.
 */
async function exportOldBoards(): Promise<void> {
  if (!oldBoard || !window) return;
  const picked = await dialog.showSaveDialog(window, {
    title: "Export the old boards",
    defaultPath: join(app.getPath("downloads"), boardFileName([], new Date())),
    filters: [{ name: "Board file", extensions: ["boards"] }],
  });
  if (picked.canceled || !picked.filePath) return;
  const file = picked.filePath;
  showShellPage({ kind: "old-boards-export", status: "writing", file, lines: "" });
  const stopped = serverSetup === "board" && server !== null;
  if (stopped) await leaveServer("this-computer");
  // A file of that name is refused, and the dialog has asked whether to replace it.
  if (existsSync(file)) rmSync(file);
  try {
    const { code, output } = await runBundleCommand(
      bundle,
      ["old-boards", "export", file],
      { [brandEnv("BOARD_HOME")]: oldBoard, [brandEnv("RUNNER_HOME")]: runner.home },
      EXPORT_TIMEOUT_MS,
    );
    showShellPage({ kind: "old-boards-export", status: code === 0 ? "written" : "failed", file, lines: output });
  } finally {
    if (stopped) void startLocal();
  }
}

/** Keeps the old board for now, as before the first run: Cortex brings its boards in once it is chosen (#410). */
async function keepBoard(): Promise<void> {
  await leaveServer("board");
  await handOverService("board");
  shown = { server: "local", board: null };
  // This computer's own Cortex stops with the choice: the old board shows a Cortex elsewhere beside it, never that one.
  const cortexUrl = prefs.cortexUrl === localCortexUrl(process.env) ? null : prefs.cortexUrl;
  savePrefs({ ...prefs, setup: "board", cortexUrl, shown }, "choice of where the server runs");
  if (!cortexUrl) groups = { ...groups, cortex: emptyGroup("cortex", "not-set") };
  shellPage = null;
  if (!server) await startLocal();
  await loadShown();
}

let joining: Promise<void> = Promise.resolve();

/**
 * Joins this computer's runner to the Cortex elsewhere the app shows, with a code the app makes there with its own
 * session, as the first run promised. Once it has joined, or works for that Cortex already, nothing happens. Why it
 * didn't is logged, and the Cortex page's Use this computer row shows where it stands.
 */
function joinChosenCortex(): Promise<void> {
  // One at a time, and none dropped: a call made while one runs (after sign-in, once the runner started, after a new
  // address) runs after it, and finds the runner joined already or joins it to the Cortex chosen since.
  joining = joining.then(joinOnce).catch((error: unknown) => console.warn(`[${BRAND.id}] joining Cortex:`, error));
  return joining;
}

async function joinOnce(): Promise<void> {
  const cortexUrl = prefs.cortexUrl;
  if (switchingSetup || runningSetup() !== "elsewhere" || !cortexUrl || !server) return;
  if ((await cortexSignedIn(cortexUrl, cortexFetch)) !== "yes") return;
  const problem = await ownRunner.joinCortex(cortexUrl, async () => {
    // A write with the session cookie must say where it came from (publicGuard.ts), as the page's own would.
    const response = await cortexFetch(`${cortexUrl}${JOIN_CODES_PATH}`, {
      method: "POST",
      headers: { origin: cortexUrl },
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error(`it answered ${response.status}`);
    const made = NewJoinCode.safeParse(await response.json().catch(() => null));
    if (!made.success) throw new Error("its answer wasn't a code");
    return made.data.code;
  });
  if (problem) console.warn(`[${BRAND.id}] this computer's runner didn't join ${cortexUrl}: ${problem}`);
}

/** Checks the address is a Cortex and keeps it; null forgets it. A new address signs the app out of the old one. */
async function setCortexAddress(address: string | null): Promise<DesktopCortexAddressResult> {
  const before = prefs.cortexUrl;
  if (address === null) {
    if (before) await signOutOfCortex(before);
    savePrefs({ ...prefs, cortexUrl: null }, "Cortex address");
    groups = { ...groups, cortex: emptyGroup("cortex", "not-set") };
    if (shown.server === "cortex") await showBoard({ server: "local", board: null });
    else publishBoards();
    return { ok: true, cortexUrl: null };
  }
  const checked = await checkCortexAddress(address, plainFetch);
  if (!checked.ok) return checked;
  if (checked.url !== before) {
    if (before) await signOutOfCortex(before);
    savePrefs({ ...prefs, cortexUrl: checked.url }, "Cortex address");
    groups = { ...groups, cortex: emptyGroup("cortex", "loading") };
    signIn = { status: "idle", error: null };
    if (shown.server === "cortex") await showBoard({ server: "cortex", board: null });
  }
  void refreshBoards();
  return { ok: true, cortexUrl: checked.url };
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Shows an OS notification; clicking it shows the window and tells the page what was clicked. */
function showToast(notification: DesktopNotification): void {
  if (!Notification.isSupported()) return;
  const toast = new Notification({ title: notification.title, body: notification.body, icon: appIcon() });
  toasts.add(toast);
  if (!notification.settingsTarget) boardToasts.add(toast);
  // Windows doesn't always report a toast that timed out into the Action Center as closed.
  if (toasts.size > MAX_SHOWN) toasts.delete(toasts.values().next().value!);
  toast.on("click", () => {
    toasts.delete(toast);
    showWindow();
    window?.webContents.send(NOTIFICATION_CLICK_CHANNEL, notification);
  });
  toast.on("close", () => toasts.delete(toast));
  toast.on("failed", () => toasts.delete(toast));
  toast.show();
}

function savePrefs(next: DesktopPrefs, what: string): void {
  prefs = next;
  try {
    writePrefs(app.getPath("userData"), prefs);
  } catch (error) {
    // The choice still applies until the shell quits.
    console.error(`[${BRAND.id}] could not save the ${what}:`, error);
  }
}

/** Every change to the update state reaches the page, the tray and, once per version, an OS notification. */
function onUpdateState(state: DesktopUpdateState): void {
  window?.webContents.send(UPDATE_STATE_CHANNEL, state);
  refreshTrayMenu();
  const notice = updateNotification(state);
  if (!notice || !state.version || prefs.notifiedUpdate === state.version) return;
  savePrefs({ ...prefs, notifiedUpdate: state.version }, "notified update");
  showToast({
    id: `update-${state.version}`,
    ...notice,
    taskId: null,
    settingsTarget: "board.desktop",
  });
}

function setAutoCheckUpdates(enabled: boolean): void {
  savePrefs({ ...prefs, autoCheckUpdates: enabled }, "update check choice");
  updater.setAutoCheck(enabled);
  refreshTrayMenu();
}

/** The Insiders switch in Settings. An Arch install's package decides instead, and the updater ignores it there. */
function setInsiders(enabled: boolean): void {
  if (updater.state.insidersFrom === "package") return;
  savePrefs({ ...prefs, insiders: enabled }, "Insiders choice");
  updater.setInsiders(enabled);
}

function currentWhatsNew(): DesktopWhatsNew {
  return { currentVersion: BRAND.version, since: whatsNewSince, showReleaseNotes: prefs.showReleaseNotes };
}

/** The dialog closed: this version's notes are seen. "Don't show after updates" also turns them off. */
function dismissWhatsNew(stopShowing: boolean): void {
  whatsNewSince = null;
  const next = dismissedPrefs(prefs, BRAND.version, updates.mode, stopShowing);
  if (next) savePrefs(next, "release notes choice");
}

function openReleaseNotes(): void {
  const url = updater.releaseNotesUrl();
  if (url) void shell.openExternal(url);
}

/**
 * Restarts into the downloaded update. The server we run stops first, gracefully (its WAL checkpoint), after any
 * restart in flight; an attached server isn't ours and stays up. If the installer can't start, the server comes
 * back and the app keeps running, with the error in Settings.
 */
function installUpdate(): void {
  void updater.install(
    async () => {
      if (restart) await restart;
      const owned = ownsServer ? server : null;
      server = null;
      refreshTrayMenu();
      stopping = owned ? owned.stop() : null;
      try {
        await stopping;
      } finally {
        stopping = null;
      }
    },
    async () => {
      if (!ownsServer || server || quitting) return;
      try {
        server = await connectServer(serverOptions());
        serverSetup = runningSetup();
        ownsServer = server.owned;
        localProblem = null;
        if (shown.server === "local" || runningSetup() === "this-computer") void loadShown();
      } catch (error) {
        localProblem = startProblem(error);
        if (shown.server === "local" && !quitting && (await reportStartFailure(error)) === 0) app.quit();
      } finally {
        void refreshBoards();
        refreshTrayMenu();
      }
    },
  );
}

function showWindow(): void {
  // Before the first start there is nothing to show yet; during a restart the window exists and shows the board.
  if (!window && !windowMayOpen) {
    showRequested = true;
    return;
  }
  window ??= createWindow(false);
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

/** Settings › Board › Desktop app's Cortex rows. */
const CORTEX_SETTINGS_TARGET = "board.desktop.cortex";
/** Settings › Integrations › Fleet's row for letting another board run tasks here, with its pairing code. */
const RUNNER_SETTINGS_TARGET = "integrations.fleet.runner";
/** How long a page that has just loaded gets to start listening before it is told where to go. */
const PAGE_LISTENING_MS = 1_500;

/**
 * Shows the window at a settings target of this computer's board, as clicking one of the shell's own notifications
 * does. Both targets are only in this computer's Settings: a Cortex page hasn't got them and the app's own pages don't
 * listen, so the window goes to this computer's board first.
 */
function openSettingsAt(target: string): void {
  if (!server || !boardMode()) return;
  const switching = shown.server !== "local" || shellPage !== null;
  // Switched before the window is made, so a new window loads this computer's board, not the one it is replacing.
  if (switching) void showBoard({ server: "local", board: null });
  const loading = switching || !window || window.webContents.isLoading();
  showWindow();
  const open = () =>
    window?.webContents.send(NOTIFICATION_CLICK_CHANNEL, {
      id: `settings-${target}`,
      title: "",
      body: "",
      taskId: null,
      settingsTarget: target,
    } satisfies DesktopNotification);
  if (!loading) open();
  else window?.webContents.once("did-finish-load", () => setTimeout(open, PAGE_LISTENING_MS));
}

/** Starts hidden, so a start at login stays in the tray. */
const startAtLogin = loginItem([HIDDEN_ARG]);

const TRAY_ICON_LABELS: Record<TrayIconStyle, string> = { colour: "Colour", white: "White", black: "Black" };

/** Whether the tray menu is dark; Windows has a separate setting for its shell, the board's theme choice must not sway it. */
function menuIsDark(): boolean {
  return process.platform === "win32"
    ? nativeTheme.shouldUseDarkColorsForSystemIntegratedUI
    : nativeTheme.shouldUseDarkColors;
}

function buildTrayMenu(): Menu {
  const dark = menuIsDark();
  const update = updater.state;
  const updateItem = updateMenuItem(update);
  // oxlint-disable-next-line typescript/no-unsafe-class-instance-assignment -- Electron's factory returns a real Menu; the rule only trusts `new Menu()`
  return Menu.buildFromTemplate([
    { label: `Open ${productName}`, icon: menuIcon("app-window", dark), click: showWindow },
    {
      label: shownName(shown, shownGroups()) ?? SERVER_LABELS[shown.server],
      icon: menuIcon("layout-grid", dark),
      submenu: boardMenuItems(dark),
    },
    {
      label: "Copy MCP URL",
      icon: menuIcon("copy", dark),
      enabled: mcpUrl() !== null,
      click: () => {
        const url = mcpUrl();
        if (url) void clipboard.writeText(url);
      },
    },
    ...(boardMode() && chosenSetup() === "board"
      ? [
          {
            label: "Run tasks for another board…",
            icon: menuIcon("server", dark),
            enabled: server !== null,
            click: () => openSettingsAt(RUNNER_SETTINGS_TARGET),
          },
        ]
      : []),
    {
      label: "Where the server runs…",
      icon: menuIcon("server", dark),
      // `pnpm desktop` stays on `pnpm dev`'s board.
      enabled: devUrl === null,
      click: () => {
        showWindow();
        showShellPage(firstRunPage());
      },
    },
    { type: "separator" },
    {
      label: "Tray icon",
      icon: menuIcon("palette", dark),
      submenu: TRAY_ICON_STYLES.map((style) => ({
        label: TRAY_ICON_LABELS[style],
        type: "radio" as const,
        checked: prefs.trayIcon === style,
        click: () => setTrayIconStyle(style),
      })),
    },
    {
      label: "Start at login",
      // Qt menus (KDE) put a checkbox in a column of its own, left of the icons, so on Linux the state is an icon.
      ...(process.platform === "linux"
        ? {
            icon: menuIcon(startAtLogin.get() ? "square-check" : "square", dark),
            click: () => {
              startAtLogin.set(!startAtLogin.get());
              refreshTrayMenu();
            },
          }
        : {
            type: "checkbox" as const,
            checked: startAtLogin.get(),
            click: (item: MenuItem) => startAtLogin.set(item.checked),
          }),
      // A dev build would register the bare electron binary.
      enabled: app.isPackaged,
    },
    {
      label: "Check for updates automatically",
      ...(process.platform === "linux"
        ? {
            icon: menuIcon(update.autoCheck ? "square-check" : "square", dark),
            click: () => setAutoCheckUpdates(!updater.state.autoCheck),
          }
        : {
            type: "checkbox" as const,
            checked: update.autoCheck,
            click: (item: MenuItem) => setAutoCheckUpdates(item.checked),
          }),
      enabled: update.mode !== "disabled",
    },
    { type: "separator" },
    {
      label: updateItem.label,
      icon: menuIcon(updateItem.icon, dark),
      enabled: updateItem.action !== null,
      click: () => {
        if (updateItem.action === "check") updater.check();
        else if (updateItem.action === "install") installUpdate();
        else if (updateItem.action === "notes") openReleaseNotes();
      },
    },
    localProblem && !server
      ? {
          label: restart ? "Starting server…" : "Start server (not running)",
          icon: menuIcon("rotate-cw", dark),
          enabled: !restart && devUrl === null && update.status !== "installing",
          click: () => void startLocalAgain(),
        }
      : {
          label: restart ? "Restarting server…" : "Restart server",
          icon: menuIcon("rotate-cw", dark),
          // An attached server (`pnpm dev`) isn't ours to stop; an update being installed has stopped it on purpose.
          enabled: ownsServer && !restart && update.status !== "installing",
          click: restartServer,
        },
    { type: "separator" },
    { label: "Quit", icon: menuIcon("power", dark), click: () => app.quit() },
  ]);
}

function refreshTrayMenu(): void {
  tray?.setContextMenu(buildTrayMenu());
  if (badge.count === 0) tray?.setToolTip(trayToolTip());
}

/** The tray's tooltip: the app, the board on screen, and a server that isn't running. */
function trayToolTip(): string {
  const name = shownName(shown, shownGroups());
  const where = name ? ` · ${name}${shown.server === "cortex" ? " (Cortex)" : ""}` : "";
  return `${productName}${where}${localProblem && !server ? " · this computer's server isn't running" : ""}`;
}

/** The MCP address of the server whose board is on screen; one `/mcp` serves all of a server's boards. */
function mcpUrl(): string | null {
  // The API server's URL even in dev, where the window shows the Vite server instead.
  const localApi = serverSetup === "board" ? (server?.url ?? null) : null;
  return mcpAddress(shown.server, { localApi, token, cortex: prefs.cortexUrl });
}

/** The tray's board list: each server's boards, or a line saying why there are none, with what to do about it. */
function boardMenuItems(dark: boolean): MenuItemConstructorOptions[] {
  const items: MenuItemConstructorOptions[] = [];
  for (const group of shownGroups()) {
    const where = group.server;
    if (items.length) items.push({ type: "separator" });
    items.push({ label: SERVER_LABELS[where], enabled: false });
    for (const board of group.boards) {
      const on = shellPage === null && isShown(shown, where, board);
      items.push({
        label: board.archived ? `${board.name} (archived)` : board.name,
        // Qt menus put a checkbox in a column of its own (see Start at login), so on Linux the board on screen is an icon.
        ...(process.platform === "linux"
          ? on
            ? { icon: menuIcon("check", dark) }
            : {}
          : { type: "checkbox" as const, checked: on }),
        click: () => {
          showWindow();
          void showBoard({ server: where, board: board.isDefault ? null : board.id });
        },
      });
    }
    const note = groupNote(group);
    if (note) items.push(groupMenuItem(group, note, dark));
  }
  items.push({ type: "separator" }, { label: "Look again", click: () => void refreshBoards() });
  return items;
}

function groupMenuItem(group: DesktopBoardGroup, note: string, dark: boolean): MenuItemConstructorOptions {
  switch (group.status) {
    case "not-set":
      return {
        label: "Connect to Cortex…",
        icon: menuIcon("external-link", dark),
        // The address is set in this computer's Settings, which its server serves.
        enabled: server !== null,
        click: () => openSettingsAt(CORTEX_SETTINGS_TARGET),
      };
    case "signed-out":
      return {
        label: "Sign in to Cortex…",
        icon: menuIcon("log-in", dark),
        click: () => {
          showWindow();
          void showBoard({ server: "cortex", board: null });
        },
      };
    case "stopped":
      return {
        label: `${note}: start it`,
        enabled: devUrl === null && !restart,
        click: () => void startLocalAgain(),
      };
    default:
      return { label: note, enabled: false };
  }
}

function setTrayIconStyle(style: TrayIconStyle): void {
  savePrefs({ ...prefs, trayIcon: style }, "tray icon choice");
  tray?.setImage(trayIcon(style, badge.count > 0));
  refreshTrayMenu();
}

function createTray(): Tray {
  const t = new Tray(trayIcon(prefs.trayIcon, badge.count > 0));
  t.setToolTip(trayToolTip());
  t.setContextMenu(buildTrayMenu());
  t.on("click", showWindow);
  return t;
}

const startProblem = (error: unknown): string =>
  `${error instanceof Error ? error.message : ""}\n\n${error instanceof ServerStartError ? error.logs : String(error)}`.trim();

/** Resolves to the index of the button pressed: 0 is Quit, 2 (offered with a Cortex address) shows Cortex instead. */
async function reportStartFailure(error: unknown, offerCortex = false): Promise<number> {
  const { response } = await dialog.showMessageBox({
    type: "error",
    title: productName,
    message: `${productName} could not start its server`,
    detail: startProblem(error),
    buttons: ["Quit", "Open log folder", ...(offerCortex ? ["Open Cortex"] : [])],
    defaultId: offerCortex ? 2 : 0,
  });
  if (response === 1) await shell.openPath(app.getPath("logs"));
  return response;
}

/** How to start, or attach to, the process the app looks after for what was chosen (localServer.logic.ts). */
const serverOptions = (): ServerOptions => ({
  server: managedServer(runningSetup() ?? "board", { env: process.env, home: homedir(), boardPort: port }),
  bundle,
  webDist,
  attachOnly: devUrl !== null,
  onUnexpectedExit(details) {
    // The old board on screen was the app: without it there is nothing to show. Anything else, the app goes on: its
    // page or the tray says the server stopped, and starts it again.
    if (serverSetup === "board" && shown.server === "local" && shellPage === null) {
      dialog.showErrorBox(`${productName} server stopped`, details);
      app.exit(1);
      return;
    }
    const setup = serverSetup;
    server = null;
    serverSetup = null;
    ownsServer = false;
    localProblem = `The server stopped.\n\n${details}`;
    if (setup === "this-computer" && chosenSetup() === "this-computer") void loadShown();
    else void refreshBoards();
    refreshTrayMenu();
  },
  onServerMoved(url) {
    server = null;
    serverSetup = null;
    ownsServer = false;
    void followMovedServer(url);
  },
});

/**
 * This computer's Cortex moved away to `url` and stopped (ADR 0043): the app shows it there now, as if the user had
 * chosen a Cortex elsewhere, and runs this computer's runner alone, which the move pointed at it already. Resolves to
 * whether it did; otherwise the address page says why.
 */
async function followMovedServer(url: string): Promise<boolean> {
  const checked = await checkCortexAddress(url, plainFetch);
  if (!checked.ok) {
    showShellPage({ kind: "cortex-address", cloud: false, address: url, error: checked.error, checking: false });
    return false;
  }
  await switchTo("elsewhere", checked.url);
  void startLocal().then(() => joinChosenCortex());
  await loadShown();
  return true;
}

/**
 * The background service's Cortex says where the server went when a move stopped it, as a notice in the runner's data
 * dir: the app is attached to that Cortex, not its parent, or was closed then. Followed once, then forgotten. Until it
 * is, This computer starts no Cortex of its own on the copy the server left.
 */
async function followServiceMove(): Promise<boolean> {
  const url = movedServer();
  if (!url || chosenSetup() !== "this-computer") return false;
  if (serverSetup === "this-computer") {
    server = null;
    serverSetup = null;
    ownsServer = false;
  }
  if (await followMovedServer(url)) forgetMovedServer();
  return true;
}

/** Stops the server we run and starts it again, then reloads the window onto the new one. */
function restartServer(): void {
  if (!ownsServer || restart || updater.state.status === "installing") return;
  const old = server;
  // The window keeps showing the board, which reconnects by itself; until then nothing is served.
  server = null;
  const setup = runningSetup();
  restart = (async () => {
    try {
      await old?.stop();
      const next = await connectServer(serverOptions());
      // Another choice was made meanwhile: what this started isn't wanted any more (as in startLocal).
      if (runningSetup() !== setup) {
        if (next.owned) await next.stop();
        return;
      }
      // Attaching means something still answers on the port (the old server not gone yet); there is nothing of ours to
      // run. Unless the background service was given the local server meanwhile, which has taken over.
      if (!next.owned && !next.fromService && !quitting) {
        throw new ServerStartError(`The old server is still answering on port ${port}; it did not restart.`, "");
      }
      if (quitting) {
        await next.stop();
        return;
      }
      server = next;
      serverSetup = setup;
      ownsServer = next.owned;
      if (shown.server === "local" || runningSetup() === "this-computer") void loadShown();
    } catch (error) {
      localProblem = startProblem(error);
      // Quitting mid-restart isn't a failure to report. Otherwise the tray stays, so Restart server can try again.
      if (shown.server === "local" && !quitting && (await reportStartFailure(error)) === 0) app.quit();
    } finally {
      restart = null;
      void refreshBoards();
    }
  })();
  refreshTrayMenu();
}

/**
 * Clears the HTTP cache on the first start of a new version, before the window loads anything: a cached index.html
 * from the old one would load its old bundles until Ctrl+R (desktop.md). A failure only costs that safeguard.
 */
async function clearCacheAfterVersionChange(): Promise<void> {
  if (!shouldClearCache(prefs, BRAND.version)) return;
  try {
    await session.defaultSession.clearCache();
    savePrefs({ ...prefs, cacheVersion: BRAND.version }, "cache version");
  } catch (error) {
    console.error(`[${BRAND.id}] could not clear the cache:`, error);
  }
}

/** Starts this computer's server, or attaches to it. The error, when it didn't, is also kept as `localProblem`. */
async function startLocal(): Promise<unknown> {
  const setup = runningSetup();
  if (!setup) return null;
  if (setup === "this-computer" && movedServer()) {
    void followServiceMove();
    return null;
  }
  // Already running for this choice, as when the first run is answered again with the same: keep the handle the app
  // has, which knows whether the app owns it.
  if (server && serverSetup === setup) return null;
  try {
    const started = await connectServer(serverOptions());
    // Another choice was made while it started: it isn't the one wanted any more.
    if (runningSetup() !== setup) {
      if (started.owned) await started.stop();
      return null;
    }
    server = started;
    serverSetup = setup;
    ownsServer = server.owned;
    localProblem = null;
    return null;
  } catch (error) {
    localProblem = startProblem(error);
    return error;
  } finally {
    void refreshBoards();
  }
}

/** Starts this computer's server again after it didn't start or stopped, from the tray or the app's page. */
function startLocalAgain(): Promise<void> {
  if (server || restart || devUrl !== null) return restart ?? Promise.resolve();
  restart = (async () => {
    refreshTrayMenu();
    await startLocal();
    // Narrowed to null above, but startLocal has set it since.
    const started = server as BoardServer | null;
    if (quitting && started?.owned) await started.stop();
    else if (shown.server === "local" || runningSetup() === "this-computer") await loadShown();
  })().finally(() => {
    restart = null;
    refreshTrayMenu();
  });
  return restart;
}

/** Whether a tray click or a second launch may open the window: once the board to show is known to be showable. */
let windowMayOpen = false;

function openWindow(): void {
  windowMayOpen = true;
  window = createWindow(showRequested || !process.argv.includes(HIDDEN_ARG));
  void loadShown();
}

/** How often the list is read again while nothing else asks: a board made or renamed elsewhere shows up. */
const BOARDS_REFRESH_MS = 2 * 60 * 1000;
/** How often the app looks for a notice that a server move stopped the service's Cortex it is attached to. */
const SERVICE_MOVE_CHECK_MS = 5000;

async function start(): Promise<void> {
  tray = createTray();
  // Before the server, not alongside it: a tray click or second launch opens a window as soon as it may.
  await clearCacheAfterVersionChange();
  const local = startLocal();
  if (chosenSetup() !== "board") {
    // The first run, this computer's Cortex or one elsewhere: the window opens at once on what to show meanwhile (the
    // first run, or that Cortex is starting), and moves on once the process has started.
    openWindow();
    void local.then(() => (runningSetup() === "elsewhere" ? joinChosenCortex() : loadShown()));
  } else if (shown.server === "cortex") {
    // Cortex doesn't wait for this computer's server, and opens whether or not it starts.
    openWindow();
    await local;
  } else {
    const error = await local;
    if (error) {
      // Quitting from the tray mid-startup kills the server; that isn't a failure to report.
      const answer = quitting ? 0 : await reportStartFailure(error, prefs.cortexUrl !== null);
      if (answer !== 2) {
        app.exit(quitting ? 0 : 1);
        return;
      }
      remember({ server: "cortex", board: null });
    }
    openWindow();
  }
  refreshTrayMenu();
  setInterval(() => void refreshBoards(), BOARDS_REFRESH_MS).unref();
  // Attached to the service's Cortex, nothing else says when a server move stops it.
  setInterval(() => {
    if (serverSetup === "this-computer" && server?.fromService) void followServiceMove();
  }, SERVICE_MOVE_CHECK_MS).unref();
  // An AppImage update moves the app to a file named for the new version; point Start at login at this one.
  if (process.platform === "linux" && process.env.APPIMAGE && startAtLogin.get()) startAtLogin.set(true);
  updater.start();
}

if (app.requestSingleInstanceLock()) {
  app.setAppUserModelId(`com.${BRAND.id}.desktop${sandbox ? ".sandbox" : ""}`);
  app.on("second-instance", showWindow);
  app.on("activate", showWindow);
  // Without a listener Electron quits when the last window closes; we live in the tray.
  app.on("window-all-closed", () => {});
  // The board reports its light/dark/system choice; "system" lets nativeTheme follow the OS itself.
  // Only the page of the board on screen may ask for anything: the theme, notifications, badges, updates, the list.
  // Another server's page, a page of the app's own and a frame inside the board are refused.
  const fromBoard = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) =>
    fromBoardOnScreen(
      { url: event.senderFrame?.url ?? null, topFrame: event.senderFrame?.parent === null },
      { origin: shownOrigin(), appPage: shellPage !== null },
    );
  // Changing where the app goes, or signing it out, is for this computer's own pages only.
  const fromLocalBoard = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) =>
    fromBoard(event) && shown.server === "local";
  ipcMain.on(SET_THEME_CHANNEL, (event, theme: unknown) => {
    if (isDesktopTheme(theme) && fromBoard(event)) nativeTheme.themeSource = theme;
  });
  ipcMain.on(NOTIFY_CHANNEL, (event, value: unknown) => {
    const notification = parseDesktopNotification(value);
    if (notification && fromBoard(event)) showToast(notification);
  });
  ipcMain.handle(GET_UPDATE_STATE_CHANNEL, (event) => (fromBoard(event) ? updater.state : null));
  ipcMain.on(CHECK_FOR_UPDATES_CHANNEL, (event) => {
    if (fromBoard(event)) updater.check();
  });
  ipcMain.on(INSTALL_UPDATE_CHANNEL, (event) => {
    if (fromBoard(event)) installUpdate();
  });
  ipcMain.on(SET_AUTO_CHECK_UPDATES_CHANNEL, (event, enabled: unknown) => {
    if (typeof enabled === "boolean" && fromBoard(event)) setAutoCheckUpdates(enabled);
  });
  ipcMain.on(SET_INSIDERS_CHANNEL, (event, enabled: unknown) => {
    if (typeof enabled === "boolean" && fromBoard(event)) setInsiders(enabled);
  });
  ipcMain.on(OPEN_RELEASE_NOTES_CHANNEL, (event) => {
    if (fromBoard(event)) openReleaseNotes();
  });
  ipcMain.handle(GET_WHATS_NEW_CHANNEL, (event) => (fromBoard(event) ? currentWhatsNew() : null));
  ipcMain.handle(LIST_RELEASES_CHANNEL, (event) => (fromBoard(event) ? releaseFeed.list() : null));
  ipcMain.on(DISMISS_WHATS_NEW_CHANNEL, (event, stopShowing: unknown) => {
    if (typeof stopShowing === "boolean" && fromBoard(event)) dismissWhatsNew(stopShowing);
  });
  ipcMain.on(SET_SHOW_RELEASE_NOTES_CHANNEL, (event, enabled: unknown) => {
    if (typeof enabled === "boolean" && fromBoard(event)) {
      savePrefs({ ...prefs, showReleaseNotes: enabled }, "release notes choice");
    }
  });
  ipcMain.on(SET_BACKGROUND_CHANNEL, (event, value: unknown) => {
    const color = parseBackgroundColor(value);
    if (!color || !fromBoard(event) || color === pageBackground) return;
    pageBackground = color;
    // Hidden windows catch up on "show" (see createWindow).
    if (window?.isVisible()) syncTitleBar(window, nativeTheme.shouldUseDarkColors, pageBackground);
  });
  ipcMain.on(SET_BADGE_CHANNEL, (event, value: unknown) => {
    const next = parseDesktopBadge(value);
    if (next && fromBoard(event)) applyBadge(next);
  });
  ipcMain.handle(GET_BOARDS_CHANNEL, async (event) => {
    if (!fromBoard(event)) return null;
    await refreshBoards();
    return boardsState(fromLocalBoard(event));
  });
  ipcMain.on(SHOW_BOARD_CHANNEL, (event, value: unknown) => {
    const choice = parseDesktopBoardChoice(value);
    if (choice && fromBoard(event)) void showBoard(choice);
  });
  ipcMain.handle(SET_CORTEX_ADDRESS_CHANNEL, (event, address: unknown) => {
    if (!fromLocalBoard(event) || (address !== null && (typeof address !== "string" || address.length > 300))) {
      return { ok: false, error: "Only this computer's board can change the Cortex address." };
    }
    return setCortexAddress(address);
  });
  ipcMain.on(SIGN_IN_TO_CORTEX_CHANNEL, (event) => {
    if (fromBoard(event)) void startSignIn();
  });
  ipcMain.on(CANCEL_CORTEX_SIGN_IN_CHANNEL, (event) => {
    if (fromBoard(event)) cancelSignIn();
  });
  // Only a Cortex page offers Use this computer: this computer's own board has nothing to join.
  const fromCortexBoard = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) =>
    fromBoard(event) && shown.server === "cortex";
  ipcMain.handle(GET_THIS_COMPUTER_CHANNEL, (event) => (fromCortexBoard(event) ? thisComputer.read() : null));
  ipcMain.handle(USE_THIS_COMPUTER_CHANNEL, (event, code: unknown) =>
    fromCortexBoard(event)
      ? thisComputer.use(code)
      : { outcome: "failed", error: "Only a Cortex page can ask to use this computer." },
  );
  ipcMain.on(SIGN_OUT_OF_CORTEX_CHANNEL, (event) => {
    if (fromLocalBoard(event) && prefs.cortexUrl) void signOutOfCortex(prefs.cortexUrl);
  });
  nativeTheme.on("updated", () => {
    // Hidden windows catch up on "show" (see createWindow).
    if (window?.isVisible()) syncTitleBar(window, nativeTheme.shouldUseDarkColors, pageBackground);
    // The menu's icons are drawn for a light or a dark menu.
    refreshTrayMenu();
  });
  app.on("before-quit", (event) => {
    quitting = true;
    updater.stop();
    // A restart in flight stops the server it started once it sees we're quitting; wait for that.
    if (restart) {
      event.preventDefault();
      window?.hide();
      void restart.finally(() => app.quit());
      return;
    }
    // A quit while an update install stops the server waits for that stop, like a restart.
    if (stopping) {
      event.preventDefault();
      window?.hide();
      void stopping.finally(() => app.quit());
      return;
    }
    if (!server?.owned) return;
    const owned = server;
    server = null;
    event.preventDefault();
    // The graceful stop can take a few seconds; don't leave a window that looks frozen meanwhile.
    window?.hide();
    void owned.stop().finally(() => app.quit());
  });
  void app.whenReady().then(start);
} else {
  app.quit();
}
