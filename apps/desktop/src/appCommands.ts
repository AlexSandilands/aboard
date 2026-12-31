import {
  BRAND,
  isPrereleaseVersion,
  type AppAnswer,
  type AppRequest,
  type AppRequestArgs,
  type AppRequestName,
  type AppResult,
  type AppTheme,
  type DesktopBoardChoice,
  type DesktopBoards,
  type DesktopLeave,
  type DesktopListedBoard,
  type DesktopPageAsk,
  type DesktopUpdateState,
} from "@repo/contracts";
import { isShown } from "./boards.logic.ts";
import { refuse } from "./controlSocket.ts";
import type { DesktopPrefs, TrayIconStyle } from "./desktopPrefs.ts";
import type { PageLoad } from "./pageLoad.ts";
import type { ShellPage } from "./shellPage.logic.ts";
import type { ThisComputerQuestion } from "./thisComputer.ts";

// What the app does for the command line (ADR 0062). It reads what the tray shows and does what the tray and Settings do.

export interface AppCommandsDeps {
  prefs: () => DesktopPrefs;
  boards: () => DesktopBoards;
  refreshBoards: () => Promise<void>;
  /** The app's own page in place of a board, if one is on screen. */
  shellPage: () => ShellPage | null;
  /** The board whose page has loaded and is on screen: not one that was only asked for, or failed. */
  onScreen: () => DesktopBoardChoice | null;
  /** Whether somebody is choosing where the server runs, on the app's own pages. */
  choosingServer: () => boolean;
  windowOpen: () => boolean;
  showWindow: () => void;
  /** Loads the board's page at once, in place of what is on screen, and says how that went. What is there stays until it is. */
  openBoard: (choice: DesktopBoardChoice) => Promise<PageLoad>;
  setTrayIcon: (icon: TrayIconStyle) => void;
  /** The icons to choose from; none where the system colours it, as on a Mac. */
  trayIcons: readonly TrayIconStyle[];
  setShowReleaseNotes: (on: boolean) => void;
  setInsiders: (on: boolean) => void;
  setAutoCheckUpdates: (on: boolean) => void;
  updates: { state: () => DesktopUpdateState; check: () => void; checked: () => Promise<void>; install: () => void };
  /** The app's own dialog, which only the user can answer. */
  askUser: (question: ThisComputerQuestion) => Promise<boolean>;
  /** Asks the page on screen about the look, or whether it can go, and tells it that it stays after all (pageAsk.ts). */
  askPage: (ask: DesktopPageAsk["ask"]) => Promise<AppAnswer>;
  /** Which side the window is on, once the page's last word on it is applied. */
  isDark: () => boolean;
  /** How long `app update` waits for a check. */
  checkMs?: number;
}

const CHECK_MS = 25_000;

class Refused extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** An error for a sentence. A server that stopped says it with the end of its log, which isn't for a terminal. */
const because = (error: string | null): string => {
  const first = error?.split("\n")[0]?.trim();
  return first ? `: ${first.replace(/\.$/, "")}.` : ".";
};

/** Why the window shows a page of the app's own and no board, in a sentence. `server` is the one the app has, if any. */
export function notShownText(page: ShellPage | null, server: string | null): string | null {
  switch (page?.kind) {
    case undefined:
      return null;
    case "unreachable":
      return `The server at ${page.cortexUrl} can't be reached${because(page.error)}`;
    case "sign-in":
      return `The app isn't signed in to ${page.cortexUrl}. Sign in from its window.`;
    case "first-run":
    case "cortex-address":
    case "old-boards-export":
      return server === null
        ? "The app hasn't been told where the server runs yet. Choose it in its window."
        : "Somebody is choosing where the server runs in the app's window.";
    case "cortex-starting":
      return "This computer's server is starting.";
    case "cortex-stopped":
      return `This computer's server isn't running${because(page.error)} The app's window says more.`;
  }
}

/** The board a word names: its id, or its name in any case. */
export function boardNamed(boards: readonly DesktopListedBoard[], named: string): DesktopListedBoard {
  const byId = boards.find(({ id }) => id === named);
  if (byId) return byId;
  const same = boards.filter(({ name }) => name.toLowerCase() === named.toLowerCase());
  if (same.length === 1) return same[0]!;
  if (same.length > 1) {
    throw new Refused(
      "AMBIGUOUS",
      `${same.length} boards are called ${named}. Use an id: ${same.map((b) => b.id).join(", ")}.`,
    );
  }
  const names = boards.map(({ name }) => name).join(", ");
  throw new Refused("NOT_FOUND", `The app has no board called ${named}.${names ? ` It has: ${names}.` : ""}`);
}

export const installQuestion = (version: string): ThisComputerQuestion => ({
  message: `Update ${BRAND.name} to v${version}?`,
  detail:
    "It was asked for from the command line. The app closes, installs the update and opens again." +
    (isPrereleaseVersion(version)
      ? "\n\nThis is a pre-release. It runs on your real board, and what it changes in the board's data can't be undone."
      : ""),
  confirm: "Restart to update",
});

export function createAppCommands(deps: AppCommandsDeps): (request: AppRequest) => Promise<AppAnswer> {
  /** One question about an update at a time, however often it is asked for. */
  let asking = false;
  /** The board on its way to the window. Another command that names it waits for the same load. */
  let opening: { board: DesktopListedBoard; done: Promise<void> } | null = null;

  /** Settles once the user has answered, which no command waits for. */
  async function askToInstall(version: string): Promise<void> {
    deps.showWindow();
    if (asking) return;
    asking = true;
    try {
      const yes = await deps.askUser(installQuestion(version));
      // Another version can have replaced it while the dialog was open.
      if (yes && deps.updates.state().version === version) deps.updates.install();
    } catch (error) {
      console.error(`[${BRAND.id}] asking to install the update:`, error);
    } finally {
      asking = false;
    }
  }

  const onScreen = (board: DesktopListedBoard): boolean => {
    const shown = deps.onScreen();
    return shown !== null && isShown(shown, board);
  };
  const listed = (board: DesktopListedBoard) => ({ id: board.id, name: board.name, shown: onScreen(board) });
  const notShown = () => notShownText(deps.shellPage(), deps.boards().cortexUrl);

  function status(): AppResult<"app status"> {
    const { cortexUrl, list } = deps.boards();
    const prefs = deps.prefs();
    return {
      version: BRAND.version,
      server: cortexUrl,
      boards: list.boards.map(listed),
      notShown: notShown(),
      windowOpen: deps.windowOpen(),
      trayIcon: deps.trayIcons.length > 0 ? prefs.trayIcon : "follows macOS",
      releaseNotes: prefs.showReleaseNotes,
      update: deps.updates.state(),
    };
  }

  async function show({ board: named }: AppRequestArgs<"app show">): Promise<AppResult<"app show">> {
    await deps.refreshBoards();
    const { list } = deps.boards();
    if (list.status !== "ok") {
      const why = notShown() ?? list.error ?? "The app can't read the server's boards now.";
      throw new Refused("NO_BOARDS", why);
    }
    const board = boardNamed(list.boards, named);
    if (opening) {
      if (opening.board.id !== board.id) {
        throw new Refused("BUSY", `The app is opening ${opening.board.name} now. Try again in a moment.`);
      }
      await opening.done;
    } else if (onScreen(board)) {
      // It stays as it is: loading it again would close what is open there.
      deps.showWindow();
    } else {
      opening = { board, done: open(board) };
      try {
        await opening.done;
      } finally {
        opening = null;
      }
    }
    return { board: { id: board.id, name: board.name, shown: true } };
  }

  async function open(board: DesktopListedBoard): Promise<void> {
    refuseWhileChoosing();
    try {
      if (deps.shellPage() === null) await refuseWithUnsaved();
      // It can have been opened from the tray meanwhile.
      refuseWhileChoosing();
      deps.showWindow();
      const load = await deps.openBoard({ board: board.isDefault ? null : board.id });
      refuseUnlessLoaded(load, board);
    } catch (error) {
      // The page may still be there, and has taken no input since it said that it could go.
      void deps.askPage({ command: "stay" });
      throw error;
    }
  }

  /** The address typed there goes with its page, and a choice under way would put its own server on screen. */
  function refuseWhileChoosing(): void {
    if (!deps.choosingServer()) return;
    throw new Refused(
      "CHOOSING",
      "Somebody is choosing where the server runs in the app's window. Finish that there or go back, then try again.",
    );
  }

  /**
   * Another page takes with it what somebody types in this one, and nobody may be there to ask. A page that says it can go takes no
   * input from then on, so nothing is typed while a slow server answers.
   */
  async function refuseWithUnsaved(): Promise<void> {
    const answer = await deps.askPage({ command: "leave" });
    // No window yet, so nothing to lose.
    if (!answer.ok && answer.code === "NO_PAGE") return;
    if (!answer.ok) throw new Refused(answer.code, answer.error);
    if ((answer.data as DesktopLeave).unsaved) {
      throw new Refused(
        "UNSAVED",
        "Something in the app's window may not be saved yet, and another board would close it. Save or close it there, then try again.",
      );
    }
  }

  function refuseUnlessLoaded(load: PageLoad, board: DesktopListedBoard): void {
    if (load.outcome === "loading") {
      throw new Refused("STILL_LOADING", `${board.name} is still loading. Look at the app's window.`);
    }
    if (load.outcome === "stopped") {
      throw new Refused("TOO_SLOW", `${board.name} took too long to load, so the app stays on the page it had.`);
    }
    // The app's own page says better what is wrong, such as that the server can't be reached.
    const why = notShown();
    if (why) throw new Refused("NO_BOARDS", why);
    if (load.outcome === "failed") {
      throw new Refused("NOT_LOADED", `${board.name} couldn't be loaded${because(load.error)}`);
    }
    if (load.outcome === "replaced" || !onScreen(board)) {
      throw new Refused("REPLACED", `The app's window went to another page before ${board.name} was there.`);
    }
  }

  function insiders({ get }: AppRequestArgs<"app insiders">): AppResult<"app insiders"> {
    if (get !== undefined) {
      const state = deps.updates.state();
      refuseWithoutUpdates(state);
      const on = get === "on";
      if (state.insidersFrom === "package" && on !== state.insiders) {
        throw new Refused(
          "PACKAGE_DECIDES",
          `The package that is installed decides this: ${BRAND.id}-insiders takes pre-releases, ${BRAND.id} doesn't.`,
        );
      }
      deps.setInsiders(on);
    }
    return { on: deps.updates.state().insiders };
  }

  async function update({ auto }: AppRequestArgs<"app update">): Promise<AppResult<"app update">> {
    const { updates } = deps;
    refuseWithoutUpdates(updates.state());
    if (auto !== undefined) {
      deps.setAutoCheckUpdates(auto === "on");
      return { update: updates.state(), asks: false };
    }
    // Does nothing when an update is on its way or ready.
    updates.check();
    await Promise.race([updates.checked(), waitFor(deps.checkMs ?? CHECK_MS)]);
    const state = updates.state();
    const ready = state.status === "ready" && state.version !== null;
    if (ready) void askToInstall(state.version!);
    return { update: state, asks: ready };
  }

  async function run(request: AppRequest): Promise<AppAnswer> {
    const done = <N extends AppRequestName>(data: AppResult<N>): AppAnswer => ({ ok: true, data });
    switch (request.command) {
      case "app status":
        return done<"app status">(status());
      case "app show":
        return done<"app show">(await show(request.args));
      case "app theme": {
        const answer = await deps.askPage(request);
        if (!answer.ok) return answer;
        // The page learns only after its answer that it follows the system again. The app has applied it by now.
        return done<"app theme">({ ...(answer.data as AppTheme), shown: deps.isDark() ? "dark" : "light" });
      }
      case "app look":
        return deps.askPage(request);
      case "app tray":
        if (deps.trayIcons.length === 0) {
          throw new Refused("NO_CHOICE", "macOS colours the menu bar icon itself, so there is none to choose.");
        }
        if (request.args.icon) deps.setTrayIcon(request.args.icon);
        return done<"app tray">({ icon: deps.prefs().trayIcon, icons: [...deps.trayIcons] });
      case "app release-notes":
        if (request.args.show) deps.setShowReleaseNotes(request.args.show === "on");
        return done<"app release-notes">({ on: deps.prefs().showReleaseNotes });
      case "app insiders":
        return done<"app insiders">(insiders(request.args));
      case "app update":
        return done<"app update">(await update(request.args));
    }
  }

  return async (request) => {
    try {
      return await run(request);
    } catch (error) {
      if (error instanceof Refused) return refuse(error.code, error.message);
      throw error;
    }
  };
}

function refuseWithoutUpdates(state: DesktopUpdateState): void {
  if (state.mode === "disabled") {
    throw new Refused(
      "UPDATES_OFF",
      `This app doesn't update itself: updates are off in ${state.disabledReason ?? "this build"}.`,
    );
  }
}

const waitFor = (ms: number) => new Promise<void>((resolve) => void setTimeout(resolve, ms).unref());
