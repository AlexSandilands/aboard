import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BOARD_ID_PATTERN, parseCortexAddress, type DesktopBoardChoice } from "@repo/contracts";
import { DESKTOP_SETUPS, type DesktopSetup } from "./localServer.logic.ts";

/** Colour is the app's own icon; white and black are single-colour glyphs for a panel that wants one. */
export const TRAY_ICON_STYLES = ["colour", "white", "black"] as const;
export type TrayIconStyle = (typeof TRAY_ICON_STYLES)[number];

/** What the shell itself remembers: preferences about the shell, not the board, so they aren't in the web settings. */
export interface DesktopPrefs {
  trayIcon: TrayIconStyle;
  /** Check for updates by itself, hourly. Check now works either way. */
  autoCheckUpdates: boolean;
  /** Take Insiders pre-releases as well as releases. Ignored where the installed package decides (Arch). */
  insiders: boolean;
  /** The newest version an OS notification has announced, so each version is announced once, across restarts. */
  notifiedUpdate: string | null;
  /** The version whose release notes the user has seen (or that was installed fresh); null until the first launch. */
  lastSeenVersion: string | null;
  /** Open the release notes on the first launch after an update. */
  showReleaseNotes: boolean;
  /**
   * The version that last started with the HTTP cache cleared. Kept apart from lastSeenVersion, which only release
   * builds record, so a cache from any other version is cleared before its old page can load (desktop.md).
   */
  cacheVersion: string | null;
  /**
   * Where the server runs, as the first run chose (docs/features/desktop.md#where-the-server-runs); null until it has, which shows
   * the first-run page.
   */
  setup: DesktopSetup | null;
  /**
   * The Cortex the app shows, as an origin; checked to be one before it was saved. This computer's own with
   * `this-computer`; with `board`, the one it shows boards of beside this computer's.
   */
  cortexUrl: string | null;
  /** The board last shown, on either server, which the app opens again at start. */
  shown: DesktopBoardChoice;
}

const DEFAULTS: DesktopPrefs = {
  trayIcon: "colour",
  autoCheckUpdates: true,
  insiders: false,
  notifiedUpdate: null,
  lastSeenVersion: null,
  showReleaseNotes: true,
  cacheVersion: null,
  setup: null,
  cortexUrl: null,
  shown: { server: "local", board: null },
};

const version = (value: unknown): string | null => (typeof value === "string" && value.length <= 50 ? value : null);
const FILE = "prefs.json";

/** A Cortex address is kept only as `parseCortexAddress` gives it, so a hand-edited one can't point the app elsewhere. */
function cortexUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const parsed = parseCortexAddress(value);
  return "url" in parsed && parsed.url === value ? parsed.url : null;
}

/**
 * A Cortex board is shown only while there is a Cortex address; otherwise this computer's default board. Once the first
 * run chose a Cortex (here or elsewhere) there is no board on this computer to show: only Cortex's.
 */
function shown(value: unknown, cortex: string | null, setup: DesktopSetup | null): DesktopBoardChoice {
  const raw = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  const onlyCortex = cortex !== null && setup !== null && setup !== "board";
  const server = (raw.server === "cortex" || onlyCortex) && cortex ? "cortex" : "local";
  const board = typeof raw.board === "string" && BOARD_ID_PATTERN.test(raw.board) ? raw.board : null;
  return server === raw.server ? { server, board } : { server, board: null };
}

/** Keeps what is valid and defaults the rest, so a hand-edited or older file never stops the shell starting. */
export function parsePrefs(value: unknown): DesktopPrefs {
  const raw = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  const trayIcon = TRAY_ICON_STYLES.find((style) => style === raw.trayIcon);
  const setup = DESKTOP_SETUPS.find((known) => known === raw.setup) ?? null;
  return {
    trayIcon: trayIcon ?? DEFAULTS.trayIcon,
    autoCheckUpdates: typeof raw.autoCheckUpdates === "boolean" ? raw.autoCheckUpdates : DEFAULTS.autoCheckUpdates,
    insiders: typeof raw.insiders === "boolean" ? raw.insiders : DEFAULTS.insiders,
    notifiedUpdate: version(raw.notifiedUpdate),
    lastSeenVersion: version(raw.lastSeenVersion),
    showReleaseNotes: typeof raw.showReleaseNotes === "boolean" ? raw.showReleaseNotes : DEFAULTS.showReleaseNotes,
    cacheVersion: version(raw.cacheVersion),
    setup,
    cortexUrl: cortexUrl(raw.cortexUrl),
    shown: shown(raw.shown, cortexUrl(raw.cortexUrl), setup),
  };
}

/** Reads `<dir>/prefs.json`; a missing or corrupt file gives the defaults. */
export function readPrefs(dir: string): DesktopPrefs {
  try {
    return parsePrefs(JSON.parse(readFileSync(join(dir, FILE), "utf8")));
  } catch {
    return { ...DEFAULTS, shown: { ...DEFAULTS.shown } };
  }
}

/** Writes through a temporary file so a crash mid-write can't leave a half-written one. */
export function writePrefs(dir: string, prefs: DesktopPrefs): void {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, FILE);
  const temp = `${file}.tmp`;
  writeFileSync(temp, `${JSON.stringify(prefs, null, 2)}\n`);
  renameSync(temp, file);
}
