import { existsSync, readFileSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BRAND,
  BRAND_REPOSITORY,
  HOSTING_GUIDE_URL,
  KEEP_CONNECTED_COMMAND,
  appHome,
  appPlaceIn,
  boardFileName,
  OLD_BOARDS_FIRST_RUN_PATH,
  JOIN_CODES_PATH,
  NewJoinCode,
  brandEnv,
  readDesktopSandbox,
  CORTEX_BUSY_PATH,
  RUNNER_HOLD_PATH,
  SIGN_OUT_PATH,
  isReleaseVersion,
  serverPlatformOf,
  type DesktopBadge,
  type DesktopBoardChoice,
  type DesktopBoardList,
  type DesktopBoards,
  type DesktopNotification,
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
import { createAppCommands } from "./appCommands.ts";
import { openControlSocket, type ControlSocket } from "./controlSocket.ts";
import { readPrefs, trayIconStyles, writePrefs, type DesktopPrefs, type TrayIconStyle } from "./desktopPrefs.ts";
import { askCortex, checkCortexAddress, cortexSignedIn, readBoards, type ServerFetch } from "./boardServers.ts";
import {
  boardPageUrl,
  choiceOfUrl,
  isCortexPage,
  saidBoard,
  type SaidBoard,
  cortexAuthPage as cortexAuthPageOf,
  fromBoardOnScreen,
  isShown,
  listNote,
  resolveChoice,
  sameChoice,
  shownName,
} from "./boards.logic.ts";
import { contextMenuItems } from "./contextMenu.logic.ts";
import { signInThroughBrowser, type BrowserSignIn } from "./cortexSignIn.ts";
import { hideWindow, keepWindow } from "./hideWindow.ts";
import { appIcon, menuIcon, trayIcon } from "./icon.ts";
import {
  APPEARANCE_ANSWER_CHANNEL,
  APPEARANCE_ASK_CHANNEL,
  BOARD_SHOWN_CHANNEL,
  BOARDS_CHANNEL,
  CANCEL_CORTEX_SIGN_IN_CHANNEL,
  CANCEL_KEEP_CONNECTED_CHANNEL,
  CHECK_FOR_UPDATES_CHANNEL,
  CHOOSE_SERVER_CHANNEL,
  FOLLOW_MOVED_SERVER_CHANNEL,
  GET_BOARDS_CHANNEL,
  SHOW_BOARD_CHANNEL,
  SIGN_IN_TO_CORTEX_CHANNEL,
  GET_KEEP_CONNECTED_CHANNEL,
  GET_SERVER_CHOICE_CHANNEL,
  GET_THIS_COMPUTER_CHANNEL,
  USE_THIS_COMPUTER_CHANNEL,
  DISMISS_WHATS_NEW_CHANNEL,
  GET_UPDATE_STATE_CHANNEL,
  GET_WHATS_NEW_CHANNEL,
  INSTALL_UPDATE_CHANNEL,
  LIST_RELEASES_CHANNEL,
  NOTIFICATION_CLICK_CHANNEL,
  NOTIFY_CHANNEL,
  REPORT_START_CHANNEL,
  OPEN_RELEASE_NOTES_CHANNEL,
  SET_AUTO_CHECK_UPDATES_CHANNEL,
  SET_BACKGROUND_CHANNEL,
  SET_BADGE_CHANNEL,
  SET_INSIDERS_CHANNEL,
  SET_KEEP_CONNECTED_CHANNEL,
  SET_SHOW_RELEASE_NOTES_CHANNEL,
  SET_THEME_CHANNEL,
  UPDATE_STATE_CHANNEL,
  WHATS_NEW_CHANNEL,
} from "./ipc.ts";
import { cortexBusy, createServiceWatch, holdRunner } from "./keepConnected.logic.ts";
import { createKeepConnected, type KeepConnectedDeps } from "./keepConnected.ts";
import { keepConnectedDemo } from "./keepConnectedDemo.ts";
import { loginItem } from "./loginItem.ts";
import { createMoveFollower } from "./moveFollower.ts";
import { exportReplacing } from "./oldBoardsExport.ts";
import { ServerStartError, connectServer, runBundleCommand, type BoardServer, type ServerOptions } from "./server.ts";
import {
  FOLLOWED_MOVE,
  afterLocalStart,
  localCortexUrl,
  managedServer,
  oldBoardPlace,
  runnerPlace,
  sandboxPlaceProblem,
  ownServerProblem,
  serviceHandover,
  type DesktopSetup,
} from "./localServer.logic.ts";
import { forgetMovedServer, movedServer, serviceCortexUrl, serviceHolds, serviceRuns } from "./service.ts";
import { createPageAsk } from "./pageAsk.ts";
import { loadPage, type PageLoad } from "./pageLoad.ts";
import { createOwnRunner, triesJoiningAgain, type JoinTry } from "./ownRunner.ts";
import {
  allowSubFrameNavigation,
  appUpdateRepo,
  decideNavigation,
  decideRedirect,
  dismissedPrefs,
  firstRunAfterTakeover,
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
  takeoverDialog,
  type Takeover,
  TRAY_TEXT,
  trayMcpItem,
  trayToolTip as trayToolTipText,
  updateMenuItem,
  updateMode,
  updateNotification,
} from "./shell.logic.ts";
import { ReleaseFeed, fetchGitHubReleases } from "./releases.ts";
import {
  SHELL_ACTION_ORIGIN,
  shellActionOf,
  shellFormAddress,
  shellFormChoice,
  shellPageUrl,
  type ShellAction,
  type ShellPage,
  waitsForServer,
} from "./shellPage.logic.ts";
import { sameLanguages, spellCheckLanguages } from "./spellCheckLanguages.logic.ts";
import { createThisComputer, type ThisComputerQuestion } from "./thisComputer.ts";
import { syncTitleBar, titleBarOptions } from "./titleBar.ts";
import { Updater } from "./updater.ts";
import { createStartLog, parseStartTimes } from "./startLog.logic.ts";
import { appendLogLine, writeWindowLog } from "./windowLog.ts";
import { createWindowRecovery, type RecoveryAnswer, type RecoveryQuestion } from "./windowRecovery.ts";
import { reloadTarget } from "./windowRecovery.logic.ts";

/**
 * Set by `pnpm desktop` and the sandbox shell: the window loads Cortex's pages from this Vite dev server, and the app
 * attaches to the Cortex `pnpm dev` (or the sandbox) runs, never starting one.
 */
const devUrl = app.isPackaged ? null : (process.env[brandEnv("DEV_URL")] ?? null);
/** Bearer token this computer's runner enforces when set. Cortex takes none. */
const token = process.env[brandEnv("TOKEN")] || null;
/** Passed by the login item so a start at login stays in the tray. */
const HIDDEN_ARG = "--hidden";

// `pnpm sandbox --desktop` opens the shell on the sandbox. It must never point at the user's own data or servers, so a
// setup that would is refused before anything else runs.
const sandbox = app.isPackaged ? null : readDesktopSandbox(process.env, join(homedir(), `.${BRAND.id}`));
function refuseSandbox(why: string): never {
  console.error(`[${BRAND.id}] refusing to open the desktop sandbox: ${why}`);
  process.exit(1);
}
if (sandbox && "error" in sandbox) refuseSandbox(sandbox.error);
// It attaches to the sandbox's Cortex and uses the runner inside it, so neither may be the user's own.
const sandboxPlace = sandbox ? sandboxPlaceProblem(process.env, sandbox.home) : null;
if (sandboxPlace) refuseSandbox(sandboxPlace);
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
 * The process of this computer's that the app looks after (docs/features/desktop.md#where-the-server-runs): this computer's
 * Cortex, or this computer's runner alone, as `serverSetup` says. Null while none runs.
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
/**
 * A start of this computer's server under way (`startLocal`): `server` is null until it is done. Another start, a switch
 * of where the server runs, an update install and a quit wait for it, so no two start on one port and data dir.
 */
let starting: Promise<unknown> | null = null;
/** What the shell remembers about itself, read once the profile path is final. */
let prefs = readPrefs(app.getPath("userData"));
// A development shell shows the Cortex it attaches to, whatever its profile kept from before.
if (devUrl !== null && (prefs.setup !== "this-computer" || prefs.cortexUrl !== localCortexUrl(process.env))) {
  const cortexUrl = localCortexUrl(process.env);
  savePrefs({ ...prefs, setup: "this-computer", cortexUrl, shown: { board: null } }, "Cortex");
}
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
 * The board of Cortex's the window shows, or shows once it can (docs/features/desktop.md#boards-on-a-cortex). The bridge
 * and every IPC check answer only that board's pages.
 */
let shown: DesktopBoardChoice = prefs.shown;
/** The app's own page on screen in place of the board (`shellPage.logic.ts`); null while a board is. */
let shellPage: ShellPage | null = null;
/** The board whose page is in the window, once it is: `shown` is already the next one while that loads. */
let onPage: DesktopBoardChoice | null = null;
/** Whether the window's page has finished loading. */
let pageLoaded = false;
/** Why this computer's server isn't running: it didn't start, or stopped. Null while it runs or is starting. */
let localProblem: string | null = null;
const emptyList = (status: DesktopBoardList["status"], error: string | null = null): DesktopBoardList => ({
  status,
  boards: [],
  error,
});
/** Cortex's boards as last read, for the tray and Settings. */
let boardList: DesktopBoardList = emptyList(prefs.cortexUrl ? "loading" : "not-set");
/** How signing in to Cortex through the browser goes. */
let signIn: { status: DesktopSignInStatus; error: string | null } = { status: "idle", error: null };
let pendingSignIn: BrowserSignIn | null = null;
const NO_BADGE: DesktopBadge = { count: 0, description: "", overlay: null };

/**
 * Where the server runs, as the first run chose; null until it has, and the app runs nothing meanwhile. `pnpm desktop`
 * and the sandbox shell are always on this computer's Cortex, which `pnpm dev` or the sandbox runs (`attachOnly`).
 */
const chosenSetup = (): DesktopSetup | null => (devUrl !== null ? "this-computer" : prefs.setup);
/** Whether the app offers to choose where the server runs: a development shell only attaches to its Cortex. */
const canChoose = devUrl === null;

/**
 * The data dir of this computer's board server from before Cortex, when it holds one: the first run offers to bring its
 * boards in, and to export them for a Cortex elsewhere.
 */
function findOldBoard(): string | null {
  if (devUrl !== null) return null;
  const dir = oldBoardPlace(process.env, homedir());
  // As the server's `hasOldData`: a folder whose first board was deleted has only the list of the others.
  return existsSync(join(dir, "data.sqlite")) || existsSync(join(dir, "server.sqlite")) ? dir : null;
}
const oldBoard = findOldBoard();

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
  noticeFeed: updates.mode === "notice-only" ? noticeFeedUrl(appUpdateConfig(), process.platform) : null,
  feedRepo: appUpdateRepo(appUpdateConfig(), BRAND_REPOSITORY),
  // The newest few are enough to find the newest release.
  listReleases: (repo) => fetchGitHubReleases(repo, netFetch, 30),
  fetch: netFetch,
  onChange: onUpdateState,
});

/**
 * Where the window loads Cortex's pages from: Cortex itself, or in development the Vite dev server in front of it, for
 * hot reload. Null while there is no Cortex address.
 */
const cortexPages = (): string | null =>
  prefs.cortexUrl && devUrl !== null ? new URL(devUrl).origin : prefs.cortexUrl;

/**
 * The origin of the board on screen; what navigation and IPC checks are made against. Without one, the reserved name of
 * the app's own buttons, which no page is ever loaded from.
 */
const shownOrigin = (): string => cortexPages() ?? SHELL_ACTION_ORIGIN;

function openExternally(url: string): void {
  if (decideNavigation(url, shownOrigin()) === "external") void shell.openExternal(url);
}

/** This computer's runner, with its token when it has one. */
const localFetch: ServerFetch = (url, init) =>
  netFetch(url, {
    ...init,
    credentials: "omit",
    headers: { ...(init?.headers as Record<string, string>), ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
/** Cortex, as the window would ask it: with the app's session cookie, and never the runner's token. */
const cortexFetch: ServerFetch = (url, init) => session.defaultSession.fetch(url, { ...init, credentials: "include" });
/** Anything else: no cookie, no token. */
const plainFetch: ServerFetch = (url, init) => netFetch(url, { ...init, credentials: "omit" });

/** The variables a command of the bundle needs to act on this computer's runner: its data dir and port. */
const runnerEnv = () => ({ [brandEnv("HOME")]: runner.home, [brandEnv("PORT")]: String(runner.port) });

/** Where this computer's runner answers: inside this computer's Cortex, or the runner alone. Null while none runs. */
const runnerUrl = (): string | null => {
  if (!server) return null;
  return serverSetup === "elsewhere" ? server.url : `http://127.0.0.1:${runner.port}`;
};

/** This computer's runner's instance id; null before it first started. */
function runnerInstanceId(): string | null {
  try {
    return readFileSync(join(runner.home, "instance-id"), "utf8").trim() || null;
  } catch {
    return null;
  }
}

/** This computer's runner when the app shows a Cortex: inside this computer's Cortex, or the app's own (ownRunner.ts). */
const ownRunner = createOwnRunner({
  url: runnerUrl,
  problem: () => localProblem,
  fetch: localFetch,
  instanceId: runnerInstanceId,
  connect: (args) => runBundleCommand(bundle, ["connect", ...args], runnerEnv()),
  ownCortexUrl: localCortexUrl(process.env),
});

/** Use this computer, for a Cortex page: the question is the app's own dialog, never the page's. */
const thisComputer = createThisComputer({
  backend: ownRunner,
  cortexUrl: () => prefs.cortexUrl,
  ask: askInDialog,
});

/** A question of the app's own about something a page asked for; Cancel is the default. */
async function askInDialog({ message, detail, confirm }: ThisComputerQuestion): Promise<boolean> {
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
}

/** The part of the background service that runs what `setup` needs on this computer. */
const servicePartOf = (setup: DesktopSetup) => managedServer(setup, { env: process.env, home: homedir() }).servicePart;

/** What the runner is asked while it goes on for a moment; a computer at full work answers late. */
const HOLD_TIMEOUT_MS = 10_000;
/** The release is some hundred megabytes unpacked, over whatever network there is. */
const FETCH_TIMEOUT_MS = 30 * 60_000;
/** Installing, stopping and starting a service, with the waits the command itself has. */
const SERVICE_TIMEOUT_MS = 5 * 60_000;

const keepConnectedDeps: KeepConnectedDeps = {
  // A service needs systemd or launchd, and a release of this very version to run (ADR 0058).
  offered:
    app.isPackaged &&
    (process.platform === "darwin" || (process.platform === "linux" && existsSync("/run/systemd/system"))) &&
    isReleaseVersion(BRAND.version) &&
    serverPlatformOf(process.platform, process.arch) !== null,
  part: () => {
    const setup = chosenSetup();
    return setup && servicePartOf(setup);
  },
  serviceOn: (part) => serviceRuns(part),
  unavailable() {
    if (updater.state.status === "installing") return "The app is being updated.";
    if (chosenSetup() === "elsewhere" && serviceRuns("cortex"))
      return "The background service runs a server on this computer, so it stays connected already.";
    // Not the app's to stop, and the service would find its folder taken.
    return server && !server.owned && !server.fromService
      ? "This computer's server was started outside the app. Stop it there first, then restart the app."
      : null;
  },
  untilLogout: process.platform === "darwin",
  lingerCommand() {
    if (process.platform !== "linux") return null;
    const { username } = userInfo();
    return existsSync(join("/var/lib/systemd/linger", username)) ? null : `sudo loginctl enable-linger ${username}`;
  },
  version: BRAND.version,
  ask: askInDialog,
  command: (part, args, signal) =>
    runBundleCommand(
      bundle,
      [KEEP_CONNECTED_COMMAND, ...args],
      {
        ...runnerEnv(),
        [brandEnv("BOARD_HOME")]: oldBoardPlace(process.env, homedir()),
        // A token is for a runner: Cortex would refuse to start with one.
        ...(part === "cortex" ? { [brandEnv("TOKEN")]: undefined } : {}),
      },
      args[0] === "fetch" ? FETCH_TIMEOUT_MS : SERVICE_TIMEOUT_MS,
      signal,
    ),
  async hold() {
    const url = runnerUrl();
    return url ? holdRunner(localFetch, `${url}${RUNNER_HOLD_PATH}`, HOLD_TIMEOUT_MS) : "gone";
  },
  async cortexBusy() {
    // Not `localFetch`: Cortex takes no runner's token, and would refuse the owner's app for it.
    return server ? cortexBusy(plainFetch, `${server.url}${CORTEX_BUSY_PATH}`, HOLD_TIMEOUT_MS) : null;
  },
  async release() {
    const url = runnerUrl();
    // One that doesn't hear it lets go by itself.
    if (url) await localFetch(`${url}${RUNNER_HOLD_PATH}`, { method: "DELETE", signal: AbortSignal.timeout(2000) });
  },
  async exclusively(work) {
    for (let busy = restart ?? starting ?? stopping; busy; busy = restart ?? starting ?? stopping) await busy;
    const run = work();
    // As a restart, which everything else that starts or stops this computer's server waits for, a quit too.
    restart = run
      .catch(() => {})
      .finally(() => {
        restart = null;
        refreshTrayMenu();
      });
    refreshTrayMenu();
    await run;
    // The board on screen connects again by itself; a page of the app's own that says nothing answers doesn't. One the user is
    // answering stays, and so does what a choice under way shows.
    const over = shellPage ? waitsForServer(shellPage) : !server;
    if (over && !quitting && !choosing && !switchingSetup) void loadShown();
    void refreshBoards();
  },
  stop: letGoOfServer,
  async start() {
    const result = await startLocal({ follow: false });
    return result instanceof Error ? result.message : null;
  },
  onFailed({ to, why, stopped }) {
    console.warn(`[${BRAND.id}] switching the background service ${to ? "on" : "off"} failed: ${why}`);
    // The page says it to a user who is looking.
    if (!stopped && window?.isVisible()) return;
    showToast({
      id: `keep-connected-${Date.now()}`,
      title: stopped
        ? "This computer's server isn't running"
        : to
          ? "This computer won't stay connected when the app is closed"
          : "This computer still stays connected",
      body: why,
      taskId: null,
      settingsTarget: "server.fleet",
    });
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: Date.now,
};
const demo = sandbox ? process.env[brandEnv("KEEP_CONNECTED_DEMO")] : undefined;
/** Keep this computer connected when the app is closed (docs/features/desktop.md#when-the-app-is-closed). */
const keepConnected = createKeepConnected(demo ? keepConnectedDemo(demo, askInDialog) : keepConnectedDeps);

/** Starts the app's own server when the service's, which it was attached to, was switched off outside the app. */
const watchService = createServiceWatch({
  attached() {
    if (!canChoose || !server?.fromService || !serverSetup || restart || starting) return null;
    return serviceHolds(servicePartOf(serverSetup)) ? null : server;
  },
  answers: (url) =>
    localFetch(`${url}/api/health`, { signal: AbortSignal.timeout(3000) }).then(
      () => true,
      () => false,
    ),
  async replace() {
    await letGoOfServer();
    await startLocalAgain();
  },
});

function createWindow(show: boolean): BrowserWindow {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 720,
    minHeight: 480,
    show: false,
    // Without this a window that starts in the tray counts as visible to its page, which then draws every change until
    // the window is shown and closed once. `ready-to-show` never comes for a window created this way.
    paintWhenInitiallyHidden: show,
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
  // The overlay is on the taskbar button, which a window in the tray does not have.
  win.on("show", () => applyWindowBadge(win));
  // Closing hides to the tray so the MCP endpoint stays up for agents.
  win.on("close", (event) => {
    if (quitting) return;
    event.preventDefault();
    hideWindow(win);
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
  win.webContents.on("did-navigate", (_event, url, status) => {
    recovery.onLoaded();
    pageLoaded = false;
    // What the last page said of a name is no longer sure: another board may have it by now.
    boardOnPage = null;
    // Every page of Cortex's answers 200, so this is whatever stands in front of it, and its page has no way back.
    if (status >= 400 && isCortexPage(url, cortexPages())) {
      showShellPage({ kind: "unreachable", cortexUrl: prefs.cortexUrl!, error: `HTTP ${status}`, canChoose });
      return;
    }
    onNavigated(url);
  });
  // The second also comes for a page that was cut short, which is as loaded as it gets.
  win.webContents.on("did-finish-load", () => (pageLoaded = true));
  win.webContents.on("did-stop-loading", () => (pageLoaded = true));
  // The preload is there by now, so an ask that went to the page before this one isn't lost.
  win.webContents.on("dom-ready", () => pageAsk.loaded());
  win.webContents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
    if (!isMainFrame) return;
    // Still the same page, so the same board: a rename changes the name in its address in place.
    if (boardOnPage) boardOnPage = saidBoard(url, boardOnPage) ?? boardOnPage;
    onNavigated(url);
  });
  win.webContents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
    // -3 is a load that was replaced by another, which isn't a failure.
    if (!isMainFrame || code === -3 || !isCortexPage(url, cortexPages())) return;
    showShellPage({ kind: "unreachable", cortexUrl: prefs.cortexUrl!, error: description, canChoose });
  });
  // The board never uses WebRTC, which CSP doesn't cover; this keeps a piece of art that gets hold of it off UDP.
  win.webContents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  // will-navigate only sees the top frame. A sub-frame stays on its srcdoc, and is never handed to the OS either.
  win.webContents.on("will-frame-navigate", (event) => {
    if (!event.isMainFrame && !allowSubFrameNavigation(event.url)) event.preventDefault();
  });
  // Not sent where the page opens a menu of its own, such as a card's: it prevents the browser's.
  win.webContents.on("context-menu", (_event, params) => {
    const contents = win.webContents;
    const items = contextMenuItems(
      params,
      {
        replaceMisspelling: (suggestion) => contents.replaceMisspelling(suggestion),
        addToDictionary: (word) => void contents.session.addWordToSpellCheckerDictionary(word),
        copyLink: (url) => clipboard.writeText(url),
      },
      SHELL_ACTION_ORIGIN,
    );
    if (items.length === 0) return;
    // The Menu key opens it at the text, not wherever the mouse is.
    const at = params.menuSourceType === "keyboard" ? { x: params.x, y: params.y } : {};
    Menu.buildFromTemplate(items).popup({ window: win, ...at });
  });
  win.webContents.on("render-process-gone", (_event, { reason, exitCode }) => recovery.gone(reason, exitCode));
  win.on("unresponsive", () => recovery.unresponsive());
  win.on("responsive", () => recovery.responsive());
  win.on("show", () => recovery.onShown());
  win.on("restore", () => recovery.onShown());
  win.on("hide", () => recovery.onHidden());
  win.on("minimize", () => recovery.onHidden());
  return win;
}

/** Brings the window back when its page crashes or stops responding. */
const recovery = createWindowRecovery({
  quitting: () => quitting,
  shown: () => window !== null && window.isVisible() && !window.isMinimized(),
  log(what) {
    try {
      writeWindowLog(join(app.getPath("logs"), "window.log"), what, window?.webContents.getURL() ?? "");
    } catch (error) {
      console.error(`[${BRAND.id}] window log:`, error);
    }
  },
  // Not from inside the event that says the page is gone: Chromium is still taking its process down.
  reload: () => void setImmediate(reloadWindow),
  endPage: endWindowPage,
  openLogs: () => void shell.openPath(app.getPath("logs")),
  ask: askAboutWindow,
});

/**
 * Ends the page's process. Killed outright: `forcefullyCrashRenderer` asks a sandboxed one on Linux in a way it can
 * ignore, and a page in an endless loop then stayed for many seconds.
 */
function endWindowPage(): void {
  if (!window) return;
  const pid = window.webContents.getOSProcessId();
  try {
    // 0 is no process, and as a pid it means this app's own group.
    if (pid <= 0) throw new Error("no process");
    process.kill(pid, "SIGKILL");
  } catch {
    window.webContents.forcefullyCrashRenderer();
  }
}

/** Loads again what was on screen after its page is gone: the app's own page, or the board at the address it was on. */
function reloadWindow(): void {
  if (!window || quitting) return;
  const target = reloadTarget(shellPage, window.webContents.getURL(), cortexPages());
  if (target.kind === "shell-page") showShellPage(target.page);
  else if (target.kind === "url") void window.loadURL(target.url);
  else void loadShown();
}

async function askAboutWindow(question: RecoveryQuestion, signal: AbortSignal): Promise<RecoveryAnswer> {
  const crashed = question === "crashed";
  const answers: RecoveryAnswer[] = crashed ? ["reload", "open-logs"] : ["wait", "reload"];
  const options: Electron.MessageBoxOptions = {
    type: "warning",
    title: productName,
    message: crashed ? `${productName}'s window keeps crashing` : `${productName} isn't responding`,
    detail: crashed
      ? "It was reloaded, but crashed again. The log folder has the details, in window.log."
      : "You can wait for it, or reload the window. Reloading loses any text you haven't saved.",
    buttons: crashed ? ["Reload", "Open log folder"] : ["Wait", "Reload"],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    signal,
  };
  const { response } = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
  return answers[response] ?? answers[0]!;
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

/** What the list shows. The Cortex address is the first run's to change, never a page's. */
function boardsState(): DesktopBoards {
  return { shown, cortexUrl: prefs.cortexUrl, list: boardList, signIn };
}

/** Tells the page and the tray that the list, the board on screen or the sign-in changed. */
function publishBoards(): void {
  window?.webContents.send(BOARDS_CHANNEL, boardsState());
  refreshTrayMenu();
}

function remember(choice: DesktopBoardChoice): void {
  shown = choice;
  if (!sameChoice(prefs.shown, choice)) savePrefs({ ...prefs, shown: choice }, "board shown");
}

let refreshing: Promise<void> | null = null;

/** Reads Cortex's boards again. A board deleted while shown is forgotten, so a restart opens Cortex's default. */
function refreshBoards(): Promise<void> {
  refreshing ??= (async () => {
    const cortexUrl = prefs.cortexUrl;
    const list = cortexUrl ? await readBoards(cortexUrl, cortexFetch, shown.board) : emptyList("not-set");
    // The address changed while it asked: the next refresh reads the new one.
    if (cortexUrl !== prefs.cortexUrl) return;
    boardList = list;
    const resolved = resolveChoice(shown, boardList);
    if (!sameChoice(resolved, prefs.shown)) savePrefs({ ...prefs, shown: resolved }, "board shown");
    publishBoards();
  })().finally(() => (refreshing = null));
  return refreshing;
}

/** How long this start of the app took, one line in `start.log` (startLog.logic.ts). */
const startLog = createStartLog(process.getCreationTime() ?? Date.now(), (line) => {
  try {
    appendLogLine(join(app.getPath("logs"), "start.log"), line);
  } catch (error) {
    console.error(`[${BRAND.id}] start log:`, error);
  }
});

/** Bumped by every load, so a slow check for an older one doesn't replace what is on screen. */
let loads = 0;

/** Switches the window to a board. The pop-ups and the unread count were the last board's, so they go. */
async function showBoard(choice: DesktopBoardChoice): Promise<void> {
  if (!prefs.cortexUrl) return;
  if (!sameChoice(choice, shown)) forgetBoardSignals();
  remember(choice);
  await loadShown();
}

/** The board `openBoard` is loading. */
let opening: DesktopBoardChoice | null = null;

/**
 * `showBoard` for the command line, which has just read the boards and asked the page whether it can go. So it loads at
 * once, without asking the server first as `loadShown` does, and waits for how it went. The page on screen stays the one that is
 * shown until the board's takes its place, since a load that takes too long is called off.
 */
async function openBoard(choice: DesktopBoardChoice): Promise<PageLoad> {
  const pages = cortexPages();
  if (!window || !pages) return { outcome: "failed", error: "the app is still starting" };
  // A slower load that was asked for before this one doesn't come in its place.
  const load = ++loads;
  opening = choice;
  try {
    const ended = await loadPage(window.webContents, boardPageUrl(pages, choice.board));
    // The app's own page took its place: Retry and signing in there open the board that was asked for.
    if (ended.outcome !== "loaded" && ended.outcome !== "stopped" && shellPage && load === loads) {
      remember(choice);
      publishBoards();
    }
    return ended;
  } finally {
    if (opening === choice) opening = null;
  }
}

/** Whether the window is where the owner chooses the server, or shows a page of a choice under way. */
const choosingServer = (): boolean =>
  choosing || ["first-run", "cortex-address", "old-boards-export"].includes(shellPage?.kind ?? "");

/**
 * Loads the board on screen, or the app's page that says why it can't: Cortex unreachable or not signed in to, or this
 * computer's Cortex starting or not running.
 */
async function loadShown(): Promise<void> {
  const load = ++loads;
  const win = window;
  if (!win) return;
  publishBoards();
  // The first run until a choice is made, staying on its address step if that is on screen, or on the page of a choice
  // under way (This computer shows Starting the server before it is saved).
  if (chosenSetup() === null) {
    if (!choosingServer()) showShellPage(firstRunPage());
    return;
  }
  // This computer's Cortex shows once it answers; until then, that it is starting or why it didn't.
  if (chosenSetup() === "this-computer" && !server) {
    showShellPage(
      localProblem
        ? { kind: "cortex-stopped", error: localProblem, canRestart: true, canChoose }
        : { kind: "cortex-starting" },
    );
    return;
  }
  const cortexUrl = prefs.cortexUrl;
  const pages = cortexPages();
  if (!cortexUrl || !pages) return;
  const asked = await askCortex(cortexUrl, cortexFetch, plainFetch);
  if (load !== loads) return;
  if (asked.state === "unreachable") {
    boardList = emptyList("unreachable", asked.error);
    showShellPage({ kind: "unreachable", cortexUrl, error: asked.error, canChoose });
    return;
  }
  startLog.reached("server");
  if (asked.state === "signed-out") {
    showShellPage({ kind: "sign-in", cortexUrl, status: signIn.status, error: signIn.error, canChoose });
    void refreshBoards();
    return;
  }
  startLog.reached("signed-in");
  shellPage = null;
  const page = boardPageUrl(pages, shown.board);
  // Marked as the first run's, the row's bring takes the place of the starter board while nothing was done on it.
  void win.loadURL(openOldBoards ? `${page}${OLD_BOARDS_FIRST_RUN_PATH}` : page);
  openOldBoards = false;
  void refreshBoards();
}

/** The board the page on screen said its address names, until another page loads. */
let boardOnPage: SaidBoard | null = null;

/** A page of the window loaded: the board it is, if it is one, is now the one on screen. */
function onNavigated(url: string): void {
  if (!isCortexPage(url, cortexPages())) return;
  shellPage = null;
  // A page whose address has a board's name says itself which that is, in a moment.
  onScreen(choiceOfUrl(url, boardOnPage) ?? opening ?? shown);
}

function onScreen(choice: DesktopBoardChoice): void {
  onPage = choice;
  if (!sameChoice(choice, shown)) {
    forgetBoardSignals();
    remember(choice);
  }
  publishBoards();
}

function showShellPage(page: ShellPage): void {
  startLog.stoppedAt(page.kind);
  shellPage = page;
  onPage = null;
  forgetBoardSignals();
  void window?.loadURL(shellPageUrl(page, productName));
  publishBoards();
}

/** A page of Cortex's sign-in, which the app shows its own page for (`cortexAuthPage` in boards.logic.ts). */
const cortexAuthPage = (url: string) => cortexAuthPageOf(url, cortexPages(), shellPage === null);

function showSignInPage(why: "sign-in" | "signed-out"): void {
  const cortexUrl = prefs.cortexUrl;
  if (!cortexUrl) return;
  const status = signIn.status === "idle" && why === "signed-out" ? "signed-out" : signIn.status;
  showShellPage({ kind: "sign-in", cortexUrl, status, error: signIn.error, canChoose });
}

/** Asks where the server runs, for the tray, the app's own pages and Settings › Cortex. Back leaves it as it is. */
function showServerChoice(): void {
  if (!canChoose) return;
  showWindow();
  showShellPage(firstRunPage());
}

const firstRunPage = (): Extract<ShellPage, { kind: "first-run" }> => ({
  kind: "first-run",
  oldBoard,
  platform: process.platform,
  back: chosenSetup() !== null,
});

/**
 * Set by the first run's This computer with Bring in my old boards ticked, once it is taken, until its board opens. Every choice
 * clears it first, so one cancelled or failed doesn't send a later one to Settings.
 */
let openOldBoards = false;

/** A choice under way: a second click while it runs would start the server twice and lose the app's hold on one. */
let choosing = false;

async function oneChoice(choose: () => Promise<void>): Promise<void> {
  if (choosing) return;
  choosing = true;
  openOldBoards = false;
  try {
    await choose();
  } finally {
    choosing = false;
  }
}

async function runShellAction(action: ShellAction, url: string): Promise<void> {
  switch (action) {
    case "choose": {
      const choice = shellFormChoice(url);
      if (!choice) return;
      // This computer with its box ticked opens at the row that brings the old boards in: the owner's click there
      // brings them, as only the owner at a page may.
      if (choice.place === "this-computer") return oneChoice(() => chooseThisComputer({ oldBoards: choice.bring }));
      return showShellPage({
        kind: "cortex-address",
        address: "",
        error: null,
        checking: false,
      });
    }
    case "connect":
      return oneChoice(() => chooseElsewhere(shellFormAddress(url) ?? ""));
    case "choose-again":
      return showServerChoice();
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
      runner: runnerInstanceId(),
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
  await showBoard(shown);
  // A Cortex elsewhere: this computer's runner joins it now that the app may ask it for a code.
  void joinChosenCortex();
}

function cancelSignIn(): void {
  // `done` settles as cancelled, which startSignIn then shows.
  pendingSignIn?.cancel();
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
  // A restart, start or start-again under way has no `server` yet: let it finish, then leave what it started.
  if (restart) await restart;
  if (starting) await starting;
  if (server && serverSetup !== next) await letGoOfServer();
}

/** Stops the server the app runs, or forgets the one it is attached to. */
async function letGoOfServer(): Promise<void> {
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
  shown = { board: null };
  savePrefs({ ...prefs, setup, cortexUrl, shown }, "choice of where the server runs");
  boardList = emptyList("loading");
  signIn = { status: "idle", error: null };
}

/** While a new choice of where the server runs is being made (switchTo). */
let switchingSetup = false;

/**
 * Moves off the current choice onto `setup`, in this order: this computer's runner stops working for the Cortex
 * elsewhere the user is leaving, so the next one gets it (a machine serves one Cortex); the server the app started for
 * the old choice stops; then the background service, where it is installed, runs what the choice needs on the runner's
 * home, which is free by then, rather than something beside it; and last the choice is saved. A Cortex the service runs
 * here at an address of its own (`serviceCortexUrl`) keeps its runner and the service as they are: only the app moves to it.
 */
async function switchTo(setup: DesktopSetup, cortexUrl: string): Promise<void> {
  // Until the choice is saved, prefs still name the Cortex being left: a join queued meanwhile (a sign-in finishing,
  // the runner starting) would join the runner back to it, so joins wait it out, and the new choice asks for its own.
  switchingSetup = true;
  // It was asked for the server being left; one that is stopping servers already is waited for (leaveServer).
  keepConnected.cancel();
  try {
    // From the saved choice, not the running server: a runner that crashed or didn't start still has its connection file.
    const leaving = chosenSetup() === "elsewhere" ? prefs.cortexUrl : null;
    const ownService = setup === "elsewhere" && cortexUrl === serviceCortexUrl();
    if (!ownService && leaving && leaving !== cortexUrl) {
      // A join under way finishes first, so leaving sees the connection it made.
      await joining;
      const problem = await ownRunner.leaveCortex(leaving);
      if (problem) console.warn(`[${BRAND.id}] this computer's runner didn't leave ${leaving}: ${problem}`);
    }
    await leaveServer(setup);
    if (!ownService) await handOverService(setup);
    await settleOn(setup, cortexUrl);
  } finally {
    switchingSetup = false;
  }
}

/**
 * This computer's runner works for another server (joined with `connect`, or Use this computer, before this version):
 * its Cortex here would start no runner beside that, so the user decides, as `setup this-machine` makes them. Unless
 * it was taken, everything stays as it was.
 */
async function takeRunnerBack(url: string): Promise<Takeover> {
  const options: Electron.MessageBoxOptions = {
    type: "question",
    title: productName,
    ...takeoverDialog(url),
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  };
  const { response } = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
  if (response !== 0) return { taken: false, refused: null };
  const problem = await ownRunner.leaveCortex(url);
  if (!problem) return { taken: true };
  return { taken: false, refused: `This computer's runner didn't stop working for ${url}: ${problem}` };
}

/** Runs what the background service, where it is installed, needs for `setup` (serviceHandover). */
async function handOverService(setup: DesktopSetup): Promise<void> {
  for (const args of serviceHandover(setup, (part) => serviceRuns(part))) {
    const { code, output } = await runBundleCommand(bundle, args, runnerEnv());
    if (code !== 0) console.warn(`[${BRAND.id}] \`${args.join(" ")}\` failed: ${output.trim()}`);
  }
}

/** This computer: start its Cortex, with this computer's runner inside it, and open it with no more questions. */
async function chooseThisComputer({ oldBoards = false } = {}): Promise<void> {
  // From the click on: the runner check and the switch run the server's commands, which take a moment.
  showShellPage({ kind: "cortex-starting" });
  // A server that moved here answers at its own address only, and its runner is no other server's to take.
  const ownUrl = serviceCortexUrl();
  if (ownUrl) {
    await followMovedServer(ownUrl);
    return;
  }
  const leaving = chosenSetup() === "elsewhere" ? prefs.cortexUrl : null;
  const elsewhere = await ownRunner.worksElsewhere(leaving);
  if (elsewhere) {
    const takeover = await takeRunnerBack(elsewhere);
    if (!takeover.taken) return showShellPage(firstRunAfterTakeover(firstRunPage(), takeover));
  }
  openOldBoards = oldBoards;
  await switchTo("this-computer", localCortexUrl(process.env));
  forgetBoardSignals();
  showShellPage({ kind: "cortex-starting" });
  if (afterLocalStart(await startLocal(), "this-computer") === "show") await loadShown();
}

/** Why the app can't switch to the Cortex at `to` while this computer's service runs one, or null. */
const ownServerProblemAt = (to: string): string | null =>
  ownServerProblem({ setup: chosenSetup(), to, ownUrl: serviceCortexUrl() }, (part) => serviceRuns(part));

/** A Cortex elsewhere: check the address, keep it, start this computer's runner and go on to sign in. */
async function chooseElsewhere(address: string): Promise<void> {
  const asked = { kind: "cortex-address", address, error: null, checking: false } as const;
  showShellPage({ ...asked, checking: true });
  const checked = await checkCortexAddress(address, plainFetch);
  let error = checked.ok ? null : checked.error;
  if (checked.ok && checked.url === localCortexUrl(process.env)) {
    error = "That is this computer's own server: choose This computer for it.";
  }
  if (checked.ok) error ??= ownServerProblemAt(checked.url);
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
 * Writes the old board server's boards to a board file for a Cortex elsewhere, with the server's own
 * `old-boards export`, which reads the folder and never changes it.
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
  const home = oldBoard;
  // The dialog has asked whether to replace a file of that name: it is replaced once the new one is whole.
  const { ok, lines } = await exportReplacing(file, (path) =>
    runBundleCommand(
      bundle,
      ["old-boards", "export", path],
      { [brandEnv("BOARD_HOME")]: home, [brandEnv("RUNNER_HOME")]: runner.home },
      EXPORT_TIMEOUT_MS,
    ),
  );
  showShellPage({ kind: "old-boards-export", status: ok ? "written" : "failed", file, lines });
}

let joining: Promise<void> = Promise.resolve();
/** Set while the app tries again by itself (`triesJoiningAgain`): usually until it is allowed to manage Cortex. */
let joinWait: NodeJS.Timeout | null = null;
/** Cortex has answered that this app can't manage it yet, and it hasn't joined or stopped trying since. */
let awaitingYes = false;
/** Why it last didn't join, as logged: said once, not at every try. */
let joinProblem: string | null = null;
/** How often it asks again. Usually it is allowed a moment after it signed in, on another device. */
const JOIN_AGAIN_MS = 30 * 1000;

/**
 * Joins this computer's runner to the Cortex elsewhere the app shows, with a code the app makes there with its own
 * session, as the first run promised. An app that can't manage Cortex yet joins once it is allowed. Once it has joined, or works for that Cortex already, nothing happens. Why it
 * didn't is logged, and the Cortex page's Use this computer row shows where it stands.
 */
function joinChosenCortex(): Promise<void> {
  // One at a time, and none dropped: a call made while one runs (after sign-in, once the runner started, after a new
  // address) runs after it, and finds the runner joined already or joins it to the Cortex chosen since.
  joining = joining.then(joinOnce).catch((error: unknown) => console.warn(`[${BRAND.id}] joining Cortex:`, error));
  return joining;
}

async function joinOnce(): Promise<void> {
  if (joinWait) clearTimeout(joinWait);
  joinWait = null;
  const cortexUrl = prefs.cortexUrl;
  if (switchingSetup || chosenSetup() !== "elsewhere" || !cortexUrl || !server) return;
  /** Ends this try, and plans the next if there is one. */
  const settle = (tried: JoinTry): void => {
    awaitingYes ||= tried === "notAllowed";
    if (triesJoiningAgain(tried, awaitingYes))
      joinWait = setTimeout(() => void joinChosenCortex(), JOIN_AGAIN_MS).unref();
    else awaitingYes = false;
  };
  const signedIn = await cortexSignedIn(cortexUrl, cortexFetch);
  if (signedIn !== "yes") {
    settle(signedIn === "no" ? "signedOut" : "unreachable");
    return;
  }
  let tried: JoinTry = "failed";
  const problem = await ownRunner.joinCortex(cortexUrl, async () => {
    // A write with the session cookie must say where it came from (publicGuard.ts), as the page's own would.
    const response = await cortexFetch(`${cortexUrl}${JOIN_CODES_PATH}`, {
      method: "POST",
      headers: { origin: cortexUrl },
      signal: AbortSignal.timeout(8000),
    });
    if (response.status === 403) {
      tried = "notAllowed";
      throw new Error("this app can't manage it yet");
    }
    if (!response.ok) throw new Error(`it answered ${response.status}`);
    const made = NewJoinCode.safeParse(await response.json().catch(() => null));
    if (!made.success) throw new Error("its answer wasn't a code");
    // From here on it is not tried again: each try would leave another code behind.
    tried = "done";
    return made.data.code;
  });
  settle(problem === null ? "done" : tried);
  const said = problem && `this computer's runner didn't join ${cortexUrl}: ${problem}`;
  if (said && said !== joinProblem) console.warn(`[${BRAND.id}] ${said}`);
  joinProblem = said;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** macOS puts the app's icon on a notification by itself, and would show this one as a picture beside it. */
const toastIcon = () => (process.platform === "darwin" ? undefined : appIcon());

/** Shows an OS notification; clicking it shows the window and tells the page what was clicked. */
function showToast(notification: DesktopNotification): void {
  if (!Notification.isSupported()) return;
  const toast = new Notification({ title: notification.title, body: notification.body, icon: toastIcon() });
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

function setShowReleaseNotes(enabled: boolean): void {
  savePrefs({ ...prefs, showReleaseNotes: enabled }, "release notes choice");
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
  keepConnected.cancel();
  void updater.install(
    async () => {
      if (restart) await restart;
      if (starting) await starting;
      const owned = ownsServer ? server : null;
      // One the app only attached to (the service's) runs on through the install: the app keeps it, and finds it again
      // if the install fails.
      if (owned) server = null;
      refreshTrayMenu();
      stopping = owned ? owned.stop() : null;
      try {
        await stopping;
      } finally {
        stopping = null;
      }
    },
    async () => {
      const setup = chosenSetup();
      if (!ownsServer || server || quitting || !setup) return;
      try {
        server = await connectServer(serverOptions(setup));
        serverSetup = setup;
        ownsServer = server.owned;
        localProblem = null;
        if (setup === "this-computer") void loadShown();
      } catch (error) {
        localProblem = startProblem(error);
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
  keepWindow(window);
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

/** Starts hidden, so a start at login stays in the tray. */
const startAtLogin = loginItem([HIDDEN_ARG]);

/** Whether the login item started this. A Mac's passes no arguments, but macOS says so itself. */
const startedHidden = () =>
  process.argv.includes(HIDDEN_ARG) || (process.platform === "darwin" && app.getLoginItemSettings().wasOpenedAtLogin);

const TRAY_ICONS = trayIconStyles(process.platform);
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
  const copyMcp = trayMcpItem(runnerUrl(), prefs.cortexUrl);
  // oxlint-disable-next-line typescript/no-unsafe-class-instance-assignment -- Electron's factory returns a real Menu; the rule only trusts `new Menu()`
  return Menu.buildFromTemplate([
    { label: `Open ${productName}`, icon: menuIcon("app-window", dark), click: showWindow },
    {
      label: shownName(shown, boardList) ?? TRAY_TEXT.boards,
      icon: menuIcon("layout-grid", dark),
      submenu: boardMenuItems(dark),
    },
    {
      label: copyMcp.label,
      icon: menuIcon("copy", dark),
      enabled: copyMcp.url !== null,
      click: () => {
        if (copyMcp.url) void clipboard.writeText(copyMcp.url);
      },
    },
    {
      label: "Where the server runs…",
      icon: menuIcon("server", dark),
      // `pnpm desktop` and the sandbox shell stay on the Cortex they attach to.
      enabled: canChoose,
      click: showServerChoice,
    },
    { type: "separator" },
    ...(TRAY_ICONS.length > 0
      ? [
          {
            label: "Tray icon",
            icon: menuIcon("palette", dark),
            submenu: TRAY_ICONS.map((style) => ({
              label: TRAY_ICON_LABELS[style],
              type: "radio" as const,
              checked: prefs.trayIcon === style,
              click: () => setTrayIconStyle(style),
            })),
          },
        ]
      : []),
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
            click: (item: MenuItem) => {
              startAtLogin.set(item.checked);
              // macOS may refuse, or wait for the user to allow it in System Settings.
              refreshTrayMenu();
            },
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
          // A development shell attaches again to the Cortex `pnpm dev` or the sandbox runs.
          enabled: !restart && update.status !== "installing",
          click: () => void startLocalAgain(),
        }
      : {
          label: restart ? "Restarting server…" : "Restart server",
          icon: menuIcon("rotate-cw", dark),
          // An attached server (`pnpm dev`'s, the service's) isn't ours to stop; an update install stopped it on purpose.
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
  return trayToolTipText(productName, shownName(shown, boardList), !!localProblem && !server);
}

/** The tray's board list: Cortex's boards, or a line saying why there are none, with what to do about it. */
function boardMenuItems(dark: boolean): MenuItemConstructorOptions[] {
  const items: MenuItemConstructorOptions[] = [{ label: TRAY_TEXT.boards, enabled: false }];
  for (const board of boardList.boards) {
    const on = shellPage === null && isShown(shown, board);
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
        void showBoard({ board: board.isDefault ? null : board.id });
      },
    });
  }
  const note = listNote(boardList);
  if (note) items.push(listMenuItem(boardList, note, dark));
  items.push({ type: "separator" }, { label: "Look again", click: () => void refreshBoards() });
  return items;
}

function listMenuItem(list: DesktopBoardList, note: string, dark: boolean): MenuItemConstructorOptions {
  if (list.status !== "signed-out") return { label: note, enabled: false };
  return {
    label: TRAY_TEXT.signIn,
    icon: menuIcon("log-in", dark),
    click: () => {
      showWindow();
      void showBoard({ board: null });
    },
  };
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
  // On a Mac a click opens the menu, whose first item opens the window.
  if (process.platform !== "darwin") t.on("click", showWindow);
  return t;
}

const pageAsk = createPageAsk({
  send: (asked) => {
    if (!window || shellPage !== null) return false;
    window.webContents.send(APPEARANCE_ASK_CHANNEL, asked);
    return true;
  },
});

/** What the command line on this computer may ask of the app (docs/features/desktop.md#commands-from-a-terminal). */
const answerCommand = createAppCommands({
  prefs: () => prefs,
  boards: boardsState,
  refreshBoards,
  shellPage: () => shellPage,
  onScreen: () => (pageLoaded ? onPage : null),
  choosingServer,
  windowOpen: () => window?.isVisible() ?? false,
  showWindow,
  openBoard,
  setTrayIcon: setTrayIconStyle,
  trayIcons: TRAY_ICONS,
  setShowReleaseNotes: (enabled) => {
    setShowReleaseNotes(enabled);
    window?.webContents.send(WHATS_NEW_CHANNEL, currentWhatsNew());
  },
  setInsiders,
  setAutoCheckUpdates,
  updates: {
    state: () => updater.state,
    check: () => updater.check(),
    checked: () => updater.checked(),
    install: installUpdate,
  },
  askUser: askInDialog,
  askPage: pageAsk.ask,
  isDark: () => nativeTheme.shouldUseDarkColors,
});

/** A development shell and a sandbox's have a folder of their own, so a command meant for the installed app misses them. */
const controlPlace = appPlaceIn(
  sandbox ? `${sandbox.home}/app` : app.isPackaged ? appHome(homedir()) : `${appHome(homedir())}-dev`,
);
let control: ControlSocket | null = null;

async function openControl(): Promise<void> {
  try {
    control = await openControlSocket({ place: controlPlace, answer: answerCommand });
  } catch (error) {
    // The app does without: nothing but the commands needs it.
    console.error(`[${BRAND.id}] no commands from a terminal:`, error);
  }
}

const startProblem = (error: unknown): string =>
  `${error instanceof Error ? error.message : ""}\n\n${error instanceof ServerStartError ? error.logs : String(error)}`.trim();

/** How to start, or attach to, the process the app looks after for `setup` (localServer.logic.ts). */
const serverOptions = (setup: DesktopSetup): ServerOptions => ({
  server: managedServer(setup, { env: process.env, home: homedir() }),
  bundle,
  webDist,
  attachOnly: devUrl !== null,
  onUnexpectedExit(details) {
    // The app goes on: its page or the tray says the server stopped, and starts it again.
    const stopped = serverSetup;
    server = null;
    serverSetup = null;
    ownsServer = false;
    localProblem = `The server stopped.\n\n${details}`;
    if (stopped === "this-computer" && chosenSetup() === "this-computer") void loadShown();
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
 * chosen a Cortex elsewhere, and runs this computer's runner alone, which the move pointed at it already. So does a page of
 * a Cortex elsewhere that moved (`moveFollower`). Resolves to why it didn't, which the address page says too, or null.
 */
async function followMovedServer(url: string): Promise<string | null> {
  const checked = await checkCortexAddress(url, plainFetch);
  if (!checked.ok) {
    showShellPage({ kind: "cortex-address", address: url, error: checked.error, checking: false });
    return checked.error;
  }
  await switchTo("elsewhere", checked.url);
  void startLocal().then(() => joinChosenCortex());
  await loadShown();
  return null;
}

/** Switch this app to it, on a page of a Cortex elsewhere that moved: the question is the app's own, never the page's. */
const moveFollower = createMoveFollower({
  canChoose,
  setup: chosenSetup,
  cortexUrl: () => prefs.cortexUrl,
  ownServerProblem: ownServerProblemAt,
  choosing: () => choosing,
  ask: askInDialog,
  exclusively: oneChoice,
  follow: followMovedServer,
});

/**
 * The background service's Cortex says where the server went when a move stopped it, as a notice in the runner's data
 * dir: the app is attached to that Cortex, not its parent, or was closed then. Followed once, then forgotten. Until it
 * is, This computer starts no Cortex of its own on the copy the server left.
 */
async function followServiceMove(): Promise<boolean> {
  const url = canChoose ? movedServer() : null;
  if (!url || chosenSetup() !== "this-computer") return false;
  if (serverSetup === "this-computer") {
    server = null;
    serverSetup = null;
    ownsServer = false;
  }
  if ((await followMovedServer(url)) === null) forgetMovedServer();
  return true;
}

/** Stops the server we run and starts it again, then reloads the window onto the new one. */
function restartServer(): void {
  if (!ownsServer || restart || updater.state.status === "installing") return;
  const old = server;
  const setup = chosenSetup();
  if (!setup) return;
  // The window keeps showing the board, which reconnects by itself; until then nothing is served.
  server = null;
  restart = (async () => {
    try {
      await old?.stop();
      const next = await connectServer(serverOptions(setup));
      // Another choice was made meanwhile: what this started isn't wanted any more (as in startLocal).
      if (chosenSetup() !== setup) {
        if (next.owned) await next.stop();
        return;
      }
      // Attaching means something still answers on the port (the old server not gone yet); there is nothing of ours to
      // run. Unless the background service was given this computer's server meanwhile, which has taken over.
      if (!next.owned && !next.fromService && !quitting) {
        throw new ServerStartError(`The old server is still answering on ${next.url}; it did not restart.`, "");
      }
      if (quitting) {
        await next.stop();
        return;
      }
      server = next;
      serverSetup = setup;
      ownsServer = next.owned;
      if (setup === "this-computer") void loadShown();
    } catch (error) {
      // The tray stays, so Restart server can try again.
      localProblem = startProblem(error);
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

/**
 * Starts this computer's server, or attaches to it, after any start under way. The error, when it didn't, is also kept as
 * `localProblem`.
 */
function startLocal({ follow = true }: { follow?: boolean } = {}): Promise<unknown> {
  const run = (starting ?? Promise.resolve()).then(startLocalOnce);
  const tracked = run.finally(() => {
    if (starting === tracked) starting = null;
  });
  starting = tracked;
  return tracked.then((result) => {
    if (result !== FOLLOWS_MOVE) return result;
    // After the start, which the follow's switch of where the server runs waits for. What called this goes on once the
    // app shows the server where it went; a start-again can't wait, as the switch waits for it (`restart`).
    // Either way the follow shows what comes next, so the caller doesn't.
    const following = followServiceMove();
    return follow ? following.then((followed) => (followed ? FOLLOWED_MOVE : null)) : FOLLOWED_MOVE;
  });
}

/** What `startLocalOnce` answers when this computer's Cortex moved away: the app follows it instead of starting one. */
const FOLLOWS_MOVE = Symbol("follows the move");

async function startLocalOnce(): Promise<unknown> {
  const setup = chosenSetup();
  if (!setup) return null;
  // A development shell stays on the Cortex it attaches to: a move is the user's to follow, not a sandbox's.
  if (setup === "this-computer" && canChoose && movedServer()) return FOLLOWS_MOVE;
  // Already running for this choice, as when the first run is answered again with the same: keep the handle the app
  // has, which knows whether the app owns it.
  if (server && serverSetup === setup) return null;
  try {
    const started = await connectServer(serverOptions(setup));
    // Another choice was made while it started, or the app is quitting: it isn't wanted any more.
    if (chosenSetup() !== setup || quitting) {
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

/**
 * Starts this computer's server again after it didn't start or stopped, from the tray or the app's page. A development
 * shell attaches again to the Cortex `pnpm dev` or the sandbox runs.
 */
function startLocalAgain(): Promise<void> {
  if (server || restart) return restart ?? Promise.resolve();
  restart = (async () => {
    refreshTrayMenu();
    const result = await startLocal({ follow: false });
    // Narrowed to null above, but startLocal has set it since.
    const started = server as BoardServer | null;
    if (quitting && started?.owned) await started.stop();
    else if (afterLocalStart(result, chosenSetup()) === "nothing") return;
    else if (chosenSetup() === "this-computer") await loadShown();
    // A runner alone started again joins the Cortex chosen, as at the first start.
    else if (chosenSetup() === "elsewhere") void joinChosenCortex();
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
  window = createWindow(showRequested || !startedHidden());
  void loadShown();
}

/** Checks spelling in the system's languages. A Mac picks them by itself. */
function pickSpellCheckLanguages(): void {
  if (process.platform === "darwin") return;
  const { defaultSession } = session;
  const current = defaultSession.getSpellCheckerLanguages();
  const last = prefs.spellCheckLanguages;
  const languages = spellCheckLanguages({
    current,
    last,
    locale: app.getLocale(),
    preferred: app.getPreferredSystemLanguages(),
    available: defaultSession.availableSpellCheckerLanguages,
  });
  if (!languages) return;
  if (!sameLanguages(languages, current)) defaultSession.setSpellCheckerLanguages(languages);
  if (!last || !sameLanguages(languages, last)) savePrefs({ ...prefs, spellCheckLanguages: languages }, "dictionaries");
}

/** How often the list is read again while nothing else asks: a board made or renamed elsewhere shows up. */
const BOARDS_REFRESH_MS = 2 * 60 * 1000;
/**
 * How often the app looks at the service: for a notice that a server move stopped the Cortex it is attached to, whether
 * it was switched off outside the app, and whether the first run's choice to switch it on can be carried out.
 */
const SERVICE_CHECK_MS = 5000;

async function start(): Promise<void> {
  tray = createTray();
  void openControl();
  pickSpellCheckLanguages();
  // Before the server, not alongside it: a tray click or second launch opens a window as soon as it may.
  await clearCacheAfterVersionChange();
  // The window opens at once on what to show meanwhile (the first run, or that this computer's Cortex is starting), and
  // moves on once the process has started. Until the first choice nothing runs.
  const local = startLocal();
  openWindow();
  void local.then((started) => {
    const next = afterLocalStart(started, chosenSetup());
    if (next === "join") return joinChosenCortex();
    return next === "show" ? loadShown() : undefined;
  });
  refreshTrayMenu();
  setInterval(() => void refreshBoards(), BOARDS_REFRESH_MS).unref();
  // Attached to the service's Cortex, nothing else says when a server move stops it.
  setInterval(() => {
    if (serverSetup === "this-computer" && server?.fromService) void followServiceMove();
    if (!movedServer()) void watchService();
  }, SERVICE_CHECK_MS).unref();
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
      setShowReleaseNotes(enabled);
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
  ipcMain.on(REPORT_START_CHANNEL, (event, value: unknown) => {
    const times = parseStartTimes(value);
    if (times && fromBoard(event)) startLog.shown(times);
  });
  ipcMain.handle(GET_BOARDS_CHANNEL, async (event) => {
    if (!fromBoard(event)) return null;
    await refreshBoards();
    return boardsState();
  });
  ipcMain.on(SHOW_BOARD_CHANNEL, (event, value: unknown) => {
    const choice = parseDesktopBoardChoice(value);
    if (choice && fromBoard(event)) void showBoard(choice);
  });
  ipcMain.on(BOARD_SHOWN_CHANNEL, (event, value: unknown) => {
    const choice = parseDesktopBoardChoice(value);
    if (!choice || !fromBoard(event)) return;
    boardOnPage = saidBoard(event.senderFrame?.url ?? "", choice);
    if (boardOnPage) onScreen(choice);
  });
  ipcMain.on(SIGN_IN_TO_CORTEX_CHANNEL, (event) => {
    if (fromBoard(event)) void startSignIn();
  });
  ipcMain.on(CANCEL_CORTEX_SIGN_IN_CHANNEL, (event) => {
    if (fromBoard(event)) cancelSignIn();
  });
  ipcMain.handle(GET_THIS_COMPUTER_CHANNEL, (event) => (fromBoard(event) ? thisComputer.read() : null));
  ipcMain.handle(USE_THIS_COMPUTER_CHANNEL, (event, code: unknown) =>
    fromBoard(event)
      ? thisComputer.use(code)
      : { outcome: "failed", error: "Only a page of the server can ask to use this computer." },
  );
  ipcMain.handle(GET_SERVER_CHOICE_CHANNEL, (event) => (fromBoard(event) ? moveFollower.offered() : null));
  ipcMain.on(CHOOSE_SERVER_CHANNEL, (event) => {
    if (fromBoard(event)) showServerChoice();
  });
  ipcMain.handle(FOLLOW_MOVED_SERVER_CHANNEL, (event, address: unknown) =>
    fromBoard(event)
      ? moveFollower.follow(address)
      : { outcome: "failed", error: "Only a page of the server can ask to follow it." },
  );
  ipcMain.handle(GET_KEEP_CONNECTED_CHANNEL, (event) => (fromBoard(event) ? keepConnected.read() : null));
  ipcMain.on(SET_KEEP_CONNECTED_CHANNEL, (event, on: unknown) => {
    if (typeof on !== "boolean" || !fromBoard(event)) return;
    void keepConnected.set(on);
  });
  ipcMain.on(CANCEL_KEEP_CONNECTED_CHANNEL, (event) => {
    if (fromBoard(event)) keepConnected.cancel();
  });
  ipcMain.on(APPEARANCE_ANSWER_CHANNEL, (event, value: unknown) => {
    if (fromBoard(event)) pageAsk.answered(value);
  });
  nativeTheme.on("updated", () => {
    // Hidden windows catch up on "show" (see createWindow).
    if (window?.isVisible()) syncTitleBar(window, nativeTheme.shouldUseDarkColors, pageBackground);
    // The menu's icons are drawn for a light or a dark menu.
    refreshTrayMenu();
  });
  app.on("before-quit", (event) => {
    quitting = true;
    keepConnected.cancel();
    recovery.stop();
    updater.stop();
    void control?.close();
    control = null;
    const quitAfter = (work: Promise<unknown>) => {
      event.preventDefault();
      // `systemctl stop` signals Chromium's own processes too. While this waits it starts the GPU process again, from a
      // zygote that is gone, and aborts the app after a few failures: so without the zygote, and without that limit in
      // case it still fails. Only now: a graphics failure while running must still end the app.
      app.commandLine.appendSwitch("no-zygote");
      app.commandLine.appendSwitch("disable-gpu-process-crash-limit");
      // The graceful stop can take a few seconds; don't leave a window that looks frozen meanwhile.
      if (window) hideWindow(window);
      void work.finally(() => app.quit());
    };
    // A restart in flight stops the server it started once it sees we're quitting; wait for that.
    if (restart) return quitAfter(restart);
    // A start under way sees we're quitting and stops what it started: wait for that, then quit.
    if (starting) return quitAfter(starting);
    // A quit while an update install stops the server waits for that stop, like a restart.
    if (stopping) return quitAfter(stopping);
    if (!server?.owned) return;
    const owned = server;
    server = null;
    quitAfter(owned.stop());
  });
  void app.whenReady().then(start);
} else {
  app.quit();
}
