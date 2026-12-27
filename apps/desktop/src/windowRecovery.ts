import { decideGone, recentReloads } from "./windowRecovery.logic.ts";

/** How long a window that came on screen not responding gets before the app asks about it. */
export const HANG_MS = 10_000;
/** After Wait, how long until it asks again about a window that still doesn't respond. */
export const WAIT_AGAIN_MS = 60_000;

/** The page crashed too often, or it doesn't respond. */
export type RecoveryQuestion = "crashed" | "hung";
export type RecoveryAnswer = "reload" | "wait" | "open-logs";

export interface WindowRecoveryDeps {
  quitting: () => boolean;
  /** Whether the window is on screen: a question about one in the tray waits until it is opened. */
  shown: () => boolean;
  log: (what: string) => void;
  /** Loads again what the window was showing. */
  reload: () => void;
  /** Ends the page's process, as one that hangs can't load anything; `gone` follows. */
  endPage: () => void;
  openLogs: () => void;
  /** Asks in a native dialog, which closes when `signal` aborts. */
  ask: (question: RecoveryQuestion, signal: AbortSignal) => Promise<RecoveryAnswer>;
}

export interface WindowRecovery {
  gone(reason: string, exitCode: number): void;
  unresponsive(): void;
  responsive(): void;
  /** The window came on screen. */
  onShown(): void;
  /** The window went to the tray or the taskbar. */
  onHidden(): void;
  /** A page loaded, so whatever was wrong with the last one is over. */
  onLoaded(): void;
  /** The app is quitting: closes any question. */
  stop(): void;
}

/** Brings the window back when its page crashes or hangs (docs/features/desktop.md#when-the-window-crashes). */
export function createWindowRecovery(deps: WindowRecoveryDeps): WindowRecovery {
  /** When the app reloaded by itself. */
  let reloads: number[] = [];
  /** The question on screen, if any. */
  let asking: AbortController | null = null;
  /** It crashed too often, and the user hasn't chosen what to do yet. */
  let gaveUp = false;
  let hung = false;
  let hangTimer: ReturnType<typeof setTimeout> | undefined;
  /** Until when Wait holds, also when the window is hidden and shown meanwhile. */
  let waitUntil = 0;
  /** The user chose to reload a page that hangs: its end is no crash. */
  let ending = false;

  function dropQuestion(): void {
    asking?.abort();
    asking = null;
  }

  function notHung(): void {
    hung = false;
    waitUntil = 0;
    clearTimeout(hangTimer);
  }

  /** The answer, or null when the question was dropped meanwhile. */
  async function ask(question: RecoveryQuestion): Promise<RecoveryAnswer | null> {
    const controller = new AbortController();
    asking = controller;
    const answer = await deps.ask(question, controller.signal);
    if (controller.signal.aborted) return null;
    asking = null;
    return answer;
  }

  async function askCrashed(): Promise<void> {
    if (asking) return;
    // The window stays blank until it is reloaded, so the question comes back after the log folder opened.
    for (;;) {
      const answer = await ask("crashed");
      if (answer === null) return;
      if (answer === "reload") break;
      deps.openLogs();
    }
    gaveUp = false;
    reloads = [];
    deps.reload();
  }

  function askHungIn(ms: number): void {
    clearTimeout(hangTimer);
    if (hung && !asking && deps.shown()) hangTimer = setTimeout(() => void askHung(), ms);
  }

  async function askHung(): Promise<void> {
    const answer = await ask("hung");
    if (answer === "reload") {
      ending = true;
      deps.endPage();
    } else if (answer !== null) {
      waitUntil = Date.now() + WAIT_AGAIN_MS;
      askHungIn(WAIT_AGAIN_MS);
    }
  }

  return {
    gone(reason, exitCode) {
      notHung();
      dropQuestion();
      if (ending) {
        ending = false;
        if (deps.quitting()) return;
        deps.log("reloaded by the user, as it wasn't responding");
        reloads = [];
        deps.reload();
        return;
      }
      const now = Date.now();
      const decision = decideGone({ reason, quitting: deps.quitting(), shown: deps.shown(), reloads, now });
      if (decision === "ignore") return;
      deps.log(`${reason}, exit code ${exitCode}${decision === "reload" ? "" : ", not reloaded: too many crashes"}`);
      if (decision === "reload") {
        reloads = [...recentReloads(reloads, now), now];
        deps.reload();
        return;
      }
      gaveUp = true;
      if (decision === "ask") void askCrashed();
    },
    unresponsive() {
      if (hung || deps.quitting()) return;
      hung = true;
      deps.log("not responding");
      // Chromium says so only once input has gone unanswered for 15 seconds, so there is nothing more to wait for.
      askHungIn(0);
    },
    responsive() {
      if (!hung) return;
      deps.log("responding again");
      notHung();
      dropQuestion();
    },
    onShown() {
      if (deps.quitting()) return;
      if (gaveUp) void askCrashed();
      else askHungIn(Math.max(HANG_MS, waitUntil - Date.now()));
    },
    onHidden() {
      clearTimeout(hangTimer);
    },
    onLoaded() {
      gaveUp = false;
      notHung();
      dropQuestion();
    },
    stop() {
      gaveUp = false;
      notHung();
      dropQuestion();
    },
  };
}
