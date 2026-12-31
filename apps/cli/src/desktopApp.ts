import { existsSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import {
  APP_ANSWER_MAX,
  APP_HOME_ENV,
  APP_RESULTS,
  AppAnswer,
  BRAND,
  appHome,
  appPlaceIn,
  themeModesOf,
  type AppLook,
  type AppRequestArgs,
  type AppRequestName,
  type AppResult,
  type AppTheme,
  type DesktopUpdateState,
} from "@repo/contracts";
import { CliError, EXIT, usageError, type Cli } from "./cli.ts";

// The desktop app on this computer: starting it, and asking it over the socket only its user can open (ADR 0062).

/** Longer than the app takes to look for an update. */
const ANSWER_MS = 45_000;

/** Where the desktop app is on this computer, and how it is started. */
export function appHere({ platform, env, home }: Cli): { command: string; args: string[] } | null {
  if (platform === "darwin") {
    const app = [`/Applications/${BRAND.name}.app`, join(home, "Applications", `${BRAND.name}.app`)].find(existsSync);
    return app ? { command: "open", args: ["-a", app] } : null;
  }
  const places =
    platform === "win32"
      ? [env.LOCALAPPDATA, env.ProgramFiles].flatMap((dir) =>
          dir
            ? [BRAND.id, BRAND.name].flatMap((name) => [
                join(dir, "Programs", name, `${BRAND.name}.exe`),
                join(dir, name, `${BRAND.name}.exe`),
              ])
            : [],
        )
      : // The Arch package's folder, then the .deb's and the .rpm's.
        [`/opt/${BRAND.id}/${BRAND.id}`, `/opt/${BRAND.name}/${BRAND.id}`];
  const command = places.find(existsSync);
  return command ? { command, args: [] } : null;
}

const notRunning = () =>
  new CliError(
    `The desktop app doesn't answer on this computer. Open it with \`${BRAND.id} app open\`. One older than this command line has to be updated first`,
    { code: "NOT_RUNNING" },
  );

/** Where the app listens; null when it has left no address. */
function addressOf({ env, home, platform }: Cli): string | null {
  const place = appPlaceIn(env[APP_HOME_ENV] || appHome(home));
  if (platform !== "win32") return place.socket;
  try {
    const pipe = readFileSync(place.pipeFile, "utf8").trim();
    // A pipe of this computer's, never another's.
    return pipe.startsWith("\\\\.\\pipe\\") ? pipe : null;
  } catch {
    return null;
  }
}

/** Sends one line and gives the one that comes back. */
function exchange(cli: Cli, address: string, line: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = "";
    const socket = connect(address);
    const stop = (error: CliError) => {
      socket.destroy();
      reject(error);
    };
    const interrupted = () => stop(new CliError("Stopped", { exit: EXIT.interrupted, code: "INTERRUPTED" }));
    cli.interrupted.addEventListener("abort", interrupted, { once: true });
    socket.setEncoding("utf8");
    socket.setTimeout(ANSWER_MS, () =>
      stop(new CliError("The desktop app didn't answer in time", { code: "NO_ANSWER" })),
    );
    socket.on("connect", () => socket.write(`${line}\n`));
    socket.on("data", (part: string) => {
      text += part;
      if (text.length > APP_ANSWER_MAX) stop(notUnderstood());
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      const gone = error.code === "ENOENT" || error.code === "ECONNREFUSED";
      reject(
        gone ? notRunning() : new CliError(`The desktop app can't be asked: ${error.message}`, { code: "NO_ANSWER" }),
      );
    });
    socket.on("close", () => {
      cli.interrupted.removeEventListener("abort", interrupted);
      resolve(text);
    });
  });
}

const notUnderstood = () =>
  new CliError(
    `The desktop app's answer wasn't understood. This command line is v${BRAND.version}: update whichever of the two is older`,
    { code: "NOT_UNDERSTOOD" },
  );

function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Asks the app for one of its commands. */
export async function askApp<N extends AppRequestName>(
  cli: Cli,
  command: N,
  args: AppRequestArgs<N>,
): Promise<AppResult<N>> {
  const address = addressOf(cli);
  if (!address) throw notRunning();
  const text = await exchange(cli, address, JSON.stringify({ command, args }));
  if (!text) throw new CliError("The desktop app closed without an answer. Try again", { code: "NO_ANSWER" });
  const answer = AppAnswer.safeParse(json(text));
  if (!answer.success) throw notUnderstood();
  if (!answer.data.ok) throw new CliError(answer.data.error, { code: answer.data.code });
  const data = APP_RESULTS[command].safeParse(answer.data.data);
  if (!data.success) throw notUnderstood();
  return data.data as AppResult<N>;
}

/** What the app is and shows, also while it doesn't run. */
export async function appStatus(cli: Cli): Promise<{ data: unknown; text: string }> {
  let status: AppResult<"app status">;
  try {
    status = await askApp(cli, "app status", {});
  } catch (error) {
    if (!(error instanceof CliError) || error.code !== "NOT_RUNNING") throw error;
    return { data: { running: false }, text: `${error.message}.` };
  }
  const { boards, notShown, update } = status;
  const mac = cli.platform === "darwin";
  const text = [
    `${BRAND.name} v${status.version} runs, ${status.windowOpen ? "with its window open" : `in the ${mac ? "menu bar" : "tray"}`}.`,
    "",
    ...columns([
      ["Server", status.server ?? "none yet"],
      ["Board", boards.find((b) => b.shown)?.name ?? "none on screen"],
      [mac ? "Menu bar icon" : "Tray icon", status.trayIcon],
      ["Release notes", status.releaseNotes ? "shown after an update" : "not shown"],
      ["Insiders", update.insiders ? "on" : "off"],
      ["Updates", updateText(update)],
    ]),
    ...(notShown ? ["", notShown] : []),
    ...(boards.length > 0 ? ["", "Boards", ...boards.map((b) => `${b.shown ? "*" : " "} ${b.name}`)] : []),
  ].join("\n");
  return { data: { running: true, ...status }, text };
}

/** Where the app's updates stand, in a sentence. */
export function updateText(state: DesktopUpdateState): string {
  const next = `v${state.version}`;
  switch (state.mode === "disabled" ? "disabled" : state.status) {
    case "disabled":
      return `off in ${state.disabledReason ?? "this build"}`;
    case "idle":
      return state.autoCheck ? "looks by itself" : "doesn't look by itself";
    case "checking":
      return "looking for a new version";
    case "up-to-date":
      return `v${state.currentVersion} is the newest`;
    case "downloading":
      return `downloading ${next}, ${Math.round(state.percent ?? 0)}%`;
    case "ready":
      return `${next} is ready to install${state.error ? `. The last try failed: ${state.error}` : ""}`;
    case "installing":
      return `installing ${next}`;
    case "available":
      return state.noticeVia === "pacman"
        ? `${next} is out. Get it with pacman -Syu, or your AUR helper`
        : `${next} is out. Download it from the release page`;
    case "error":
      return `couldn't look: ${state.error ?? "unknown"}`;
  }
}

export function updateAnswer({ update, asks }: AppResult<"app update">, auto?: "on" | "off"): string {
  if (auto) return auto === "on" ? "The app looks for new versions by itself." : "The app no longer looks by itself.";
  if (asks) return `v${update.version} is ready. The app's window asks whether to install it now.`;
  const more = update.status === "downloading" ? " Run this again once it is there, to install it." : "";
  return `Updates: ${updateText(update).replace(/\.$/, "")}.${more}`;
}

export function checkThemeArgs(args: AppRequestArgs<"app theme">): void {
  const modes = themeModesOf(args);
  if (modes.length > 1) throw usageError(`Give one of ${modes.map((m) => `--${m}`).join(" and ")}`);
}

export function themeText(theme: AppTheme, args: AppRequestArgs<"app theme">): string {
  const { mode, shown, light, dark, themes } = theme;
  const now = mode === "system" ? `${shown}, as the system is` : `always ${mode}`;
  const used = light.id === dark.id ? light.name : `${light.name} when light, ${dark.name} when dark`;
  const line = `The app uses ${used}, and is ${now}.`;
  if (args.name !== undefined || themeModesOf(args).length > 0) return line;
  const on = (id: string) => (id === light.id || id === dark.id ? "*" : " ");
  return [
    line,
    "",
    "Themes",
    ...columns(
      themes.map((t) => [
        `${on(t.id)} ${t.name}`,
        t.id,
        [t.own ? "your own" : "", t.sides.length === 1 ? `${t.sides[0]} only` : ""].filter(Boolean).join(", "),
      ]),
    ),
  ].join("\n");
}

const flagOf = (key: string): string => `--${key.replaceAll(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
const shownValue = (value: string | number | boolean): string =>
  typeof value === "boolean" ? (value ? "on" : "off") : String(value);

export function lookText(look: AppLook, args: AppRequestArgs<"app look">): string {
  const given = Object.keys(args);
  if (given.length > 0) {
    const parts = new Set([...(args.cardShow ?? []), ...(args.cardHide ?? [])].map((word) => word.toLowerCase()));
    return columns([
      ...look.settings.filter((s) => given.includes(s.key)).map((s) => [s.name, shownValue(s.value)]),
      ...look.card
        .filter(({ id, name }) => parts.has(id.toLowerCase()) || parts.has(name.toLowerCase()))
        .map(({ name, on }) => [name, on ? "on the card" : "off the card"]),
    ]).join("\n");
  }
  return [
    ...columns([
      ["", "Now", "Standard", "Takes"],
      ...look.settings.map((s) => [flagOf(s.key), shownValue(s.value), shownValue(s.standard), s.takes]),
    ]),
    "",
    "A card shows (--card-show, --card-hide)",
    ...look.card.map((p) => `${p.on ? "*" : " "} ${p.id.padEnd(16)}  ${p.name}${p.always ? " (always)" : ""}`),
  ].join("\n");
}

/** Rows as lines, each column as wide as its widest. */
function columns(rows: readonly (readonly string[])[]): string[] {
  const widths = (rows[0] ?? []).map((_, i) => Math.max(...rows.map((row) => row[i]!.length)));
  return rows.map((row) =>
    row
      .map((cell, i) => cell.padEnd(widths[i]!))
      .join("  ")
      .trimEnd(),
  );
}
