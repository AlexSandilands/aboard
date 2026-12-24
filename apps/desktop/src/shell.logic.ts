import {
  BRAND,
  type AnyServerRole,
  GITHUB_APP_CONNECT_PATH,
  GitHubApiRelease,
  Health,
  INSIDERS_PACKAGE_TYPE,
  splitBoardPath,
  splitReleaseNotes,
  DesktopBoardChoice,
  type DesktopBadge,
  type DesktopNotification,
  type DesktopRelease,
  type DesktopTheme,
  type DesktopUpdateMode,
  type DesktopUpdateState,
  type GitHubRepository,
} from "@repo/contracts";
import type { ShellPage } from "./shellPage.logic.ts";

/**
 * True when a `/api/health` body comes from our server in `role`, not some other app holding the port, nor one of ours
 * in another role. `board` is an older version's board server, which the app only names when it holds a port.
 */
export function isOwnHealth(body: unknown, role: AnyServerRole): boolean {
  const parsed = Health.safeParse(body);
  return parsed.success && parsed.data.id === BRAND.id && parsed.data.role === role;
}

const DESKTOP_THEMES = new Set<unknown>(["light", "dark", "system"] satisfies DesktopTheme[]);

/** Validates a theme sent over IPC by the page. */
export function isDesktopTheme(value: unknown): value is DesktopTheme {
  return DESKTOP_THEMES.has(value);
}

/** The page's background colour as the board sends it: `#rrggbb` only, lower-cased. */
export function parseBackgroundColor(value: unknown): string | null {
  return typeof value === "string" && /^#[\da-f]{6}$/i.test(value) ? value.toLowerCase() : null;
}

/** Schemes we hand to the OS. Anything else (file:, javascript:, ms-* handlers…) is dropped. */
const EXTERNAL_PROTOCOLS = new Set(["http:", "https:", "mailto:", "t3code:"]);

export type NavigationDecision = "allow" | "external" | "block";

/**
 * The server's page that posts the GitHub App's manifest to GitHub, on any board. It is the browser's: the window goes
 * to no other site, and an address handed to the OS carries no form, so posted from in here the manifest would be lost
 * (ADR 0049). The owner is signed in to GitHub there as well.
 */
const isGithubConnectPage = (url: URL): boolean => splitBoardPath(url.pathname).path === GITHUB_APP_CONNECT_PATH;

/** Board pages stay in the window; links elsewhere (PRs, tickets, T3 Code threads) go to the OS. */
export function decideNavigation(target: string, boardUrl: string): NavigationDecision {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return "block";
  }
  if (url.origin === new URL(boardUrl).origin) return isGithubConnectPage(url) ? "external" : "allow";
  return EXTERNAL_PROTOCOLS.has(url.protocol) ? "external" : "block";
}

/**
 * Whether a frame inside the board may navigate. The board's only frames are sandboxed agent art (the social
 * network's feed), which loads from srcdoc and must never go anywhere else: a document it navigated to would shed the
 * art's CSP. So a sub-frame may load only its srcdoc or a blank page.
 */
export function allowSubFrameNavigation(target: string): boolean {
  return target === "about:srcdoc" || target === "about:blank";
}

/**
 * Where a server's redirect may take a frame. will-navigate never sees a redirect, and a board on another computer may
 * send the window anywhere: the top frame follows the board's own rule, and a sub-frame stays where it may load.
 */
export function decideRedirect(target: string, isMainFrame: boolean, boardUrl: string): NavigationDecision {
  if (isMainFrame) return decideNavigation(target, boardUrl);
  return allowSubFrameNavigation(target) ? "allow" : "block";
}

/** Keeps the last `max` lines of a stream of output chunks, for error reports. */
export class LogTail {
  private lines: string[] = [];
  private partial = "";

  constructor(private readonly max = 40) {}

  push(chunk: string): void {
    const parts = (this.partial + chunk).split(/\r?\n/);
    this.partial = parts.pop() ?? "";
    this.lines.push(...parts);
    if (this.lines.length > this.max) this.lines.splice(0, this.lines.length - this.max);
  }

  toString(): string {
    return [...this.lines, this.partial].filter(Boolean).join("\n");
  }
}

const text = (value: unknown, max: number): string | null =>
  typeof value === "string" && value.length <= max ? value : null;

/** Validates a notification sent over IPC by the page; the shell shows only what it recognises. Long text is cut, not refused. */
export function parseDesktopNotification(value: unknown): DesktopNotification | null {
  if (typeof value !== "object" || value === null) return null;
  const { id, title, body, taskId, settingsTarget } = value as Record<string, unknown>;
  if (typeof title !== "string" || typeof body !== "string") return null;
  // Ids are ours and short; a long one is not from the board.
  const checked = { id: text(id, 100), taskId: taskId === null ? null : text(taskId, 100) };
  if (checked.id === null || (taskId !== null && checked.taskId === null)) return null;
  const target = text(settingsTarget, 100);
  return {
    id: checked.id,
    title: title.slice(0, 300),
    body: body.slice(0, 1000),
    taskId: checked.taskId,
    ...(target === null ? {} : { settingsTarget: target }),
  };
}

/** Validates a board the page asks to show; whether it is in the list is the server's to say. */
export function parseDesktopBoardChoice(value: unknown): DesktopBoardChoice | null {
  const parsed = DesktopBoardChoice.safeParse(value);
  return parsed.success ? parsed.data : null;
}

const PNG_DATA_URL = /^data:image\/png;base64,[A-Za-z0-9+/=]+$/;
/** A 32px badge PNG is a few hundred bytes; this leaves room and still refuses anything big. */
const MAX_OVERLAY_LENGTH = 50_000;

/** Validates the badge sent over IPC: a count, a description, and an overlay that really is a small PNG data URL. */
export function parseDesktopBadge(value: unknown): DesktopBadge | null {
  if (typeof value !== "object" || value === null) return null;
  const { count, description, overlay } = value as Record<string, unknown>;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 0 || count > 1_000_000) return null;
  const described = text(description, 200);
  if (described === null) return null;
  if (
    overlay !== null &&
    !(typeof overlay === "string" && overlay.length <= MAX_OVERLAY_LENGTH && PNG_DATA_URL.test(overlay))
  ) {
    return null;
  }
  return { count, description: described, overlay };
}

/**
 * One argument of a desktop entry's `Exec` line. The spec reserves spaces, quotes and shell characters: such an
 * argument goes in double quotes, with `"`, `` ` ``, `$` and `\` escaped inside them. The key is also a string value,
 * whose own escaping doubles every backslash after that, and a lone `%` would start a field code.
 */
function desktopExecArg(arg: string): string {
  const literal = arg.replaceAll("%", "%%");
  const quoted = /[\s"'\\><~|&;$*?#()`]/.test(literal) ? `"${literal.replace(/["`$\\]/g, "\\$&")}"` : literal;
  return quoted.replaceAll("\\", "\\\\");
}

/** The XDG autostart entry that starts the app at login on Linux, where Electron has no login items. */
export function linuxAutostartEntry(name: string, exe: string, args: readonly string[]): string {
  return [
    "[Desktop Entry]",
    "Type=Application",
    `Name=${name}`,
    `Exec=${[exe, ...args].map(desktopExecArg).join(" ")}`,
    "Terminal=false",
    "X-GNOME-Autostart-enabled=true",
    "",
  ].join("\n");
}

/**
 * Release versions are semver: `1.4.2`, or an Insiders pre-release `1.5.0-rc.1` (see scripts/release-version.ts). The
 * committed `0.0.0` is a build from source, and so is anything else.
 */
const RELEASE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc\.([1-9]\d*))?$/;

/** Major, minor, patch and rc number; a release counts as rc Infinity, since it comes after its own rcs. */
function releaseParts(version: string): number[] | null {
  const match = RELEASE_VERSION.exec(version);
  if (!match) return null;
  const parts = match.slice(1, 4).map(Number);
  return parts.some((part) => part > 0) ? [...parts, match[4] ? Number(match[4]) : Infinity] : null;
}

export function isReleaseVersion(version: string): boolean {
  return releaseParts(version) !== null;
}

/** An Insiders pre-release (`1.5.0-rc.1`), which only an install with Insiders on is offered. */
export function isPrereleaseVersion(version: string): boolean {
  return isReleaseVersion(version) && version.includes("-");
}

/**
 * Whether `candidate` is a later release than `current`, as semver orders them: `1.5.0-rc.2` after `1.5.0-rc.1`, and
 * `1.5.0` after both. Anything that isn't a release version never is.
 */
export function isNewerVersion(candidate: string, current: string): boolean {
  const a = releaseParts(candidate);
  const b = releaseParts(current);
  if (!a || !b) return false;
  for (let i = 0; i < 4; i++) {
    if (a[i] !== b[i]) return a[i]! > b[i]!;
  }
  return false;
}

export interface UpdateEnvironment {
  packaged: boolean;
  sandbox: boolean;
  platform: NodeJS.Platform;
  /** `APPIMAGE`: the AppImage file the app runs from, set by the AppImage runtime. */
  appImage: string | undefined;
  version: string;
}

/**
 * How this install gets updates. Only the Windows installer and the AppImage replace themselves; a package manager's
 * files are never written over, so its installs are only told. Dev and sandbox shells and builds from source (whose
 * version isn't a release's) never check.
 */
export function updateMode(env: UpdateEnvironment): { mode: DesktopUpdateMode; reason: string | null } {
  if (env.sandbox) return { mode: "disabled", reason: "the sandbox" };
  if (!env.packaged) return { mode: "disabled", reason: "dev builds" };
  if (!isReleaseVersion(env.version)) return { mode: "disabled", reason: "builds from source" };
  if (env.platform === "win32") return { mode: "self-update", reason: null };
  if (env.platform === "linux") return { mode: env.appImage ? "self-update" : "notice-only", reason: null };
  return { mode: "disabled", reason: "this platform" };
}

/**
 * How a notice-only install gets the new version. electron-builder's .deb and .rpm say so in `resources/package-type`
 * but come from no repo, so both are a download, as is the tarball; the Arch packages (the tarball installed under
 * /opt/<id> on a system with pacman: `pacmanInstall`) update with pacman.
 */
export function noticeVia(packageType: string | null, pacmanInstall: boolean): "pacman" | "download" {
  return (packageType === null || packageType === INSIDERS_PACKAGE_TYPE) && pacmanInstall ? "pacman" : "download";
}

/**
 * Whether this install takes Insiders pre-releases, and what decides it. pacman serves what the installed package is,
 * so there the package decides (`<name>-insiders` marks itself in `resources/package-type`) and the switch can't;
 * everywhere else it is the user's switch.
 */
export function insidersChoice(
  via: "pacman" | "download" | null,
  packageType: string | null,
  setting: boolean,
): { insiders: boolean; from: "setting" | "package" } {
  return via === "pacman"
    ? { insiders: packageType === INSIDERS_PACKAGE_TYPE, from: "package" }
    : { insiders: setting, from: "setting" };
}

export function initialUpdateState(
  mode: { mode: DesktopUpdateMode; reason: string | null },
  currentVersion: string,
  autoCheck: boolean,
  via: "pacman" | "download" | null,
  insiders: { insiders: boolean; from: "setting" | "package" } = { insiders: false, from: "setting" },
): DesktopUpdateState {
  return {
    mode: mode.mode,
    disabledReason: mode.reason,
    currentVersion,
    autoCheck,
    status: "idle",
    version: null,
    percent: null,
    checkedAt: null,
    error: null,
    noticeVia: mode.mode === "notice-only" ? via : null,
    insiders: insiders.insiders,
    insidersFrom: insiders.from,
  };
}

export type UpdateEvent =
  | { type: "checking" }
  | { type: "up-to-date"; at: number }
  | { type: "found"; version: string; at: number }
  | { type: "progress"; percent: number }
  | { type: "downloaded"; version: string }
  | { type: "error"; message: string; at: number }
  | { type: "installing" }
  | { type: "install-failed"; message: string }
  | { type: "auto-check"; enabled: boolean }
  | { type: "insiders"; enabled: boolean };

/** Statuses a check can't change: a download under way or done, or an install. */
const BUSY = new Set(["downloading", "ready", "installing"]);

/** The update state after an event from the updater (or the notice-only check, or the user). */
export function reduceUpdate(state: DesktopUpdateState, event: UpdateEvent): DesktopUpdateState {
  // A pre-release reaches only an install with Insiders on: one found or downloaded after it was turned off is dropped.
  if (
    (event.type === "found" || event.type === "downloaded") &&
    !state.insiders &&
    isPrereleaseVersion(event.version)
  ) {
    return state;
  }
  switch (event.type) {
    case "auto-check":
      return { ...state, autoCheck: event.enabled };
    case "insiders": {
      const next = { ...state, insiders: event.enabled };
      // Turning it off takes back a pre-release on offer, downloading or downloaded, so it never installs; the
      // version that runs stays, as nothing goes back a version.
      const offered = state.status === "available" || state.status === "downloading" || state.status === "ready";
      return !event.enabled && offered && state.version !== null && isPrereleaseVersion(state.version)
        ? { ...next, status: "idle", version: null, percent: null, error: null }
        : next;
    }
    case "checking":
      // A version a notice-only install already knows of stays on show while it checks again.
      return BUSY.has(state.status) || state.status === "available"
        ? state
        : { ...state, status: "checking", error: null };
    case "up-to-date":
      if (BUSY.has(state.status)) return state;
      return { ...state, status: "up-to-date", version: null, percent: null, checkedAt: event.at, error: null };
    case "found":
      if (state.status === "ready" || state.status === "installing") return state;
      return state.mode === "self-update"
        ? { ...state, status: "downloading", version: event.version, percent: 0, checkedAt: event.at, error: null }
        : { ...state, status: "available", version: event.version, percent: null, checkedAt: event.at, error: null };
    case "progress":
      return state.status === "downloading"
        ? { ...state, percent: Math.max(0, Math.min(100, Math.floor(event.percent))) }
        : state;
    case "downloaded":
      if (state.status === "installing") return state;
      return { ...state, status: "ready", version: event.version, percent: null, error: null };
    case "error":
      // A ready update stays ready, and a version a notice-only install already knows of stays known: a later
      // check failing changes neither. The error is quiet, shown only in Settings.
      if (state.status === "ready" || state.status === "installing" || state.status === "available") return state;
      return { ...state, status: "error", version: null, percent: null, checkedAt: event.at, error: event.message };
    case "installing":
      return state.status === "ready" ? { ...state, status: "installing", error: null } : state;
    case "install-failed":
      return state.status === "installing" ? { ...state, status: "ready", error: event.message } : state;
  }
}

/** Errors that mean "no network" or "no feed yet" (the release's files still uploading). */
const OFFLINE =
  /\b(404|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|net::ERR_[A-Z_]+|fetch failed|socket hang up)\b/i;

/** A failure as one sentence: `offline` when it was the network, or else the error's first line. */
function describeError(error: unknown, offline: string): string {
  const message = error instanceof Error ? error.message : String(error);
  if (OFFLINE.test(message)) return offline;
  const first = message.split("\n").find((line) => line.trim()) ?? "Unknown error";
  return first.length > 200 ? `${first.slice(0, 199)}…` : first;
}

/** A check's or download's failure as one sentence for Settings. */
export function describeUpdateError(error: unknown): string {
  return describeError(error, "Couldn't reach GitHub, or the release isn't up yet. Tries again within the hour.");
}

/** Why the release notes couldn't be read, for the dialog. */
export function describeReleasesError(error: unknown): string {
  return describeError(error, "Couldn't reach GitHub.");
}

/** The `version:` of an electron-builder feed (`latest-linux.yml`), without a YAML parser. */
export function feedVersion(yaml: string): string | null {
  const match = /^version:\s*['"]?([^'"\s]+)['"]?\s*$/m.exec(yaml);
  return match?.[1] ?? null;
}

/** The release page of a version, or the list of releases. */
export function releaseNotesUrl(repo: GitHubRepository, version: string | null): string {
  const base = `https://github.com/${repo.owner}/${repo.repo}/releases`;
  return version ? `${base}/tag/v${version}` : base;
}

/** The feed a notice-only install reads: the latest release's, which GitHub redirects to. */
export function latestFeedUrl(repo: GitHubRepository): string {
  return `https://github.com/${repo.owner}/${repo.repo}/releases/latest/download/latest-linux.yml`;
}

/**
 * The folder a release's files download from. With Insiders on, the updater reads its feed (`latest.yml`,
 * `latest-linux.yml`) from here as a generic feed: electron-updater's GitHub feed with pre-releases never offers an
 * install on `-rc.N` the release that follows it.
 */
export function releaseDownloadUrl(repo: GitHubRepository, version: string): string {
  return `https://github.com/${repo.owner}/${repo.repo}/releases/download/v${version}`;
}

function appUpdateField(appUpdateYml: string, key: string): string | null {
  return new RegExp(`^${key}:\\s*['"]?([^'"\\s]+)['"]?\\s*$`, "m").exec(appUpdateYml)?.[1] ?? null;
}

/**
 * The Linux feed named by the app's `resources/app-update.yml`, the file electron-updater reads too, so both kinds of
 * install follow the same source: a `github` provider's latest release, or a `generic` provider's folder (a test
 * build's local feed). Null when the file is missing or names neither, and the caller falls back to BRAND's repo.
 */
export function noticeFeedUrl(appUpdateYml: string | null): string | null {
  if (!appUpdateYml) return null;
  const repo = appUpdateRepo(appUpdateYml, null);
  if (repo) return latestFeedUrl(repo);
  const url = appUpdateField(appUpdateYml, "url");
  if (appUpdateField(appUpdateYml, "provider") === "generic" && url && /^https?:\/\//.test(url)) {
    return `${url.replace(/\/+$/, "")}/latest-linux.yml`;
  }
  return null;
}

/**
 * The GitHub repo `resources/app-update.yml` reads releases from, where Insiders looks for pre-releases; `fallback`
 * (BRAND's) when the file is missing. Null for a `generic` feed (a test build's local folder, which has no
 * pre-releases to look for) or a file naming neither.
 */
export function appUpdateRepo(appUpdateYml: string | null, fallback: GitHubRepository | null): GitHubRepository | null {
  if (!appUpdateYml) return fallback;
  if (appUpdateField(appUpdateYml, "provider") !== "github") return null;
  const owner = appUpdateField(appUpdateYml, "owner");
  const repo = appUpdateField(appUpdateYml, "repo");
  return owner && repo ? { owner, repo } : null;
}

export type UpdateMenuIcon = "search" | "download" | "rocket" | "external-link";

/** The tray's update item for a state: what it says, its icon, and what clicking it does (null: disabled). */
export function updateMenuItem(state: DesktopUpdateState): {
  label: string;
  icon: UpdateMenuIcon;
  action: "check" | "install" | "notes" | null;
} {
  if (state.mode === "disabled") {
    return { label: `Updates off in ${state.disabledReason ?? "this build"}`, icon: "search", action: null };
  }
  switch (state.status) {
    case "checking":
      return { label: "Checking for updates…", icon: "search", action: null };
    case "downloading":
      return { label: `Downloading v${state.version}… ${state.percent ?? 0}%`, icon: "download", action: null };
    case "ready":
      return { label: `Restart to update to v${state.version}`, icon: "rocket", action: "install" };
    case "installing":
      return { label: "Installing the update…", icon: "rocket", action: null };
    case "available":
      return { label: `v${state.version} available: release notes`, icon: "external-link", action: "notes" };
    default:
      return { label: "Check for updates", icon: "search", action: "check" };
  }
}

/** The OS notification for a version, once: when it is ready, or found on a notice-only install. */
export function updateNotification(state: DesktopUpdateState): { title: string; body: string } | null {
  if (state.status === "ready") {
    return {
      title: `${BRAND.name} v${state.version} is ready`,
      body: "Restart to install it. Click to open Settings.",
    };
  }
  if (state.status === "available") {
    const how =
      state.noticeVia === "pacman"
        ? "Update it with pacman -Syu or your AUR helper."
        : "Download it from the release page.";
    return { title: `${BRAND.name} v${state.version} is available`, body: how };
  }
  return null;
}

/** Newest first; anything that isn't a release version sorts last. */
function byVersionDesc(a: DesktopRelease, b: DesktopRelease): number {
  if (isNewerVersion(a.version, b.version)) return -1;
  if (isNewerVersion(b.version, a.version)) return 1;
  return 0;
}

/**
 * The published releases in a GitHub API response, newest first. Drafts are dropped, and so is any tag that isn't
 * `v<semver>` or `v<semver>-rc.N`: the rolling `pacman` release (docs/features/releases.md) and anything hand-made.
 * Insiders pre-releases (a `-rc.N` tag, or a release GitHub marks as a pre-release) are kept only with `insiders`. An
 * entry that doesn't fit the shape is skipped, not fatal; a response that isn't a list is null.
 */
export function parseGitHubReleases(value: unknown, insiders = false): DesktopRelease[] | null {
  if (!Array.isArray(value)) return null;
  const releases: DesktopRelease[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    const parsed = GitHubApiRelease.safeParse(entry);
    if (!parsed.success) continue;
    const release = parsed.data;
    if (release.draft) continue;
    const version = /^v(\d+\.\d+\.\d+(?:-rc\.\d+)?)$/.exec(release.tag_name)?.[1];
    if (!version || !isReleaseVersion(version) || seen.has(version)) continue;
    if ((release.prerelease || isPrereleaseVersion(version)) && !insiders) continue;
    seen.add(version);
    const { highlights, details } = splitReleaseNotes(release.body);
    releases.push({
      version,
      name: release.name?.trim() || `v${version}`,
      publishedAt: release.published_at ?? null,
      url: release.html_url,
      highlights,
      details,
    });
  }
  return releases.sort(byVersionDesc);
}

/**
 * Whether this launch should open the release notes by itself, and whether to record the running version as seen
 * now. A fresh install (nothing seen yet) records it and shows nothing; so does a downgrade, or an update with the
 * notes turned off, so turning them back on later doesn't open a backlog of releases. Builds whose updates are off
 * (dev, sandbox, from source) do neither.
 */
export function pendingWhatsNew(
  prefs: { lastSeenVersion: string | null; showReleaseNotes: boolean },
  currentVersion: string,
  mode: DesktopUpdateMode,
): { since: string | null; record: boolean } {
  if (mode === "disabled" || !isReleaseVersion(currentVersion)) return { since: null, record: false };
  const seen = prefs.lastSeenVersion;
  if (seen === null || seen === currentVersion) return { since: null, record: seen === null };
  if (prefs.showReleaseNotes && isNewerVersion(currentVersion, seen)) return { since: seen, record: false };
  return { since: null, record: true };
}

/**
 * The prefs after the release notes dialog closes: the running version counts as seen, and "Don't show after updates"
 * turns the notes off. A build whose updates are off never shows them by itself, so it keeps no version. Null when
 * nothing changes, so nothing is written.
 */
export function dismissedPrefs<T extends { lastSeenVersion: string | null; showReleaseNotes: boolean }>(
  prefs: T,
  currentVersion: string,
  mode: DesktopUpdateMode,
  stopShowing: boolean,
): T | null {
  const showReleaseNotes = stopShowing ? false : prefs.showReleaseNotes;
  const lastSeenVersion = mode === "disabled" ? prefs.lastSeenVersion : currentVersion;
  if (lastSeenVersion === prefs.lastSeenVersion && showReleaseNotes === prefs.showReleaseNotes) return null;
  return { ...prefs, lastSeenVersion, showReleaseNotes };
}

/**
 * Whether to clear the HTTP cache before the window loads: on a fresh profile and after any version change, up or
 * down. A cached index.html from another version would load that version's bundles; releases before the server sent
 * Cache-Control left copies Chromium reuses without asking. Unlike the release notes this runs in every build.
 */
export function shouldClearCache(prefs: { cacheVersion: string | null }, currentVersion: string): boolean {
  return prefs.cacheVersion !== currentVersion;
}

/**
 * What the tray's Copy MCP URL copies (docs/features/desktop.md#window-and-tray). This computer's runner when one runs here: it
 * is what agents on this computer register, as `cortex`, and passes every call on to Cortex with what only this computer
 * knows (a folder, a session to link, an image's path). Else Cortex's own `/mcp`, which serves all its boards but refuses
 * those, so the item says whose it is. Neither address carries a token.
 */
export function trayMcpItem(runnerUrl: string | null, cortexUrl: string | null): { label: string; url: string | null } {
  if (runnerUrl)
    return {
      label: "Copy MCP URL",
      url: `${runnerUrl.replace(/\/+$/, "")}/mcp`,
    };
  if (cortexUrl)
    return {
      label: "Copy the server's MCP URL",
      url: `${cortexUrl.replace(/\/+$/, "")}/mcp`,
    };
  return { label: "Copy MCP URL", url: null };
}

/** The tray's fixed words: the board list's heading and its sign-in item. The server, as the app's pages say. */
export const TRAY_TEXT = { boards: "Server", signIn: "Sign in to the server…" } as const;

/** The tray's tooltip: the app, the board on screen, and a server here that isn't running. */
export function trayToolTip(productName: string, boardName: string | null, serverDown: boolean): string {
  return `${productName}${boardName ? ` · ${boardName}` : ""}${serverDown ? " · this computer's server isn't running" : ""}`;
}

/** What the app asks before this computer stops running tasks for the server at `url`, to run the server here. */
export function takeoverDialog(url: string): { message: string; detail: string; buttons: [string, string] } {
  return {
    message: "This computer runs tasks for another server",
    detail:
      `A computer runs tasks for one server. To run the server here, this computer stops working for ${url}; ` +
      "remove it from that server's machines afterwards. Nothing on that server is deleted.",
    buttons: ["Stop and run the server here", "Cancel"],
  };
}

type FirstRunPage = Extract<ShellPage, { kind: "first-run" }>;

/** How asking to take this computer's runner back from another server went: `refused` when it didn't stop there. */
export type Takeover = { taken: true } | { taken: false; refused: string | null };

/**
 * The first run again after This computer stopped at the takeover: with why when the runner refused, and as it was
 * when the user cancelled.
 */
export function firstRunAfterTakeover(
  firstRun: FirstRunPage,
  takeover: Extract<Takeover, { taken: false }>,
): FirstRunPage {
  return takeover.refused ? { ...firstRun, refused: takeover.refused } : firstRun;
}
