import {
  BRAND,
  KeepConnectedReply,
  type DesktopKeepConnected,
  type RunnerHoldReply,
  type ServicePart,
} from "@repo/contracts";

// Keep this computer connected when the app is closed (docs/features/desktop.md#when-the-app-is-closed, ADR 0058): hands this
// computer's server over to the background service, and back. Both run it on the same folders, so it stays the same
// machine, and only one may have them at a time: the one that runs stops first, and starts again when the other doesn't.
// What is done to the service, and how that is undone, is in the server's `keep-connected` command
// (apps/server/src/osService/keepConnected.ts).

/** What the app's dialog says before it turns it on. */
export interface KeepConnectedQuestion {
  message: string;
  detail: string;
  confirm: string;
}

/** `gone`: no runner answers, so none has work. `tooOld`: a service from before it could be asked. */
export type HoldAnswer = RunnerHoldReply | "gone" | "tooOld";

export interface KeepConnectedDeps {
  /** Whether this computer and this build of the app can have it at all. */
  offered: boolean;
  /** The part of the service that would run this computer's server; null before the first run has chosen one. */
  part: () => ServicePart | null;
  /** Whether the service runs that part (`serviceRuns`). */
  serviceOn: (part: ServicePart) => boolean;
  /** Why nothing can be switched at the moment, in a sentence: the app is being updated, say. */
  unavailable: () => string | null;
  /** Null where the service goes on after the user logs out, else the command that makes it. */
  lingerCommand: () => string | null;
  /** The release the service is to run: the app's own version. */
  version: string;
  ask: (question: KeepConnectedQuestion) => Promise<boolean>;
  /** `<id>-server keep-connected …` from the app's bundle. Ended by the signal. */
  command: (part: ServicePart, args: string[], signal?: AbortSignal) => Promise<{ output: string }>;
  /** Holds new work off this computer's runner for a while, and says what still runs. */
  hold: () => Promise<HoldAnswer>;
  release: () => Promise<void>;
  /** Runs `work` with nothing else starting, stopping or switching this computer's server; a quit waits for it. */
  exclusively: (work: () => Promise<void>) => Promise<void>;
  /** Stops the app's own server, or lets go of the service's. */
  stop: () => Promise<void>;
  /** Starts the app's own server, or attaches to the service's where that is on. Resolves to why it didn't, or null. */
  start: () => Promise<string | null>;
  /** A switch came to nothing. `asked` is false for the first run's, which nobody is watching. */
  onFailed: (failure: { to: boolean; why: string }, asked: boolean) => void;
  sleep: (ms: number) => Promise<unknown>;
  now: () => number;
}

export interface KeepConnected {
  /** For the page; null where it isn't offered. */
  read: () => DesktopKeepConnected | null;
  /** Switches it, asking the user before it is turned on. Resolves once that is done, taken back or has failed. */
  set: (on: boolean) => Promise<void>;
  /** Turns it on without asking, as the first run's choice was the answer. Resolves to whether it is on. */
  turnOn: () => Promise<boolean>;
  /** Takes back a switch that hasn't begun to stop servers. */
  cancel: () => void;
}

/** How often the runner is asked what still runs, well within the time a hold lasts. */
const LOOK_MS = 2_000;
/** Looks in a row that must find nothing: what was on its way as the hold began has arrived by the second. */
const QUIET_LOOKS = 2;
/** Looks in a row that may fail: a busy computer answers late. */
const FAILED_LOOKS = 5;
/** How long a refusal is taken for granted: what it names may have been put right since. */
const REFUSAL_MS = 15_000;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The dialog's words: what stays on, for whom, and what is put on this computer for it. */
export function keepConnectedQuestion(part: ServicePart): KeepConnectedQuestion {
  const stays =
    part === "cortex"
      ? `A background service will run this computer's server from now on. It starts with the computer, so your boards ` +
        `stay available to every device that uses them, and tasks go on, while the app is closed.`
      : `A background service will connect this computer to your server from now on. It starts with the computer, so ` +
        `tasks can start and go on here while the app is closed.`;
  return {
    message: "Keep this computer connected when the app is closed?",
    detail:
      `${stays} Agents work in folders on this computer, as you, with your logins.\n\n` +
      `The app downloads the ${BRAND.name} server for it first. You can turn it off again at any time.`,
    confirm: "Keep connected",
  };
}

/** The command's last line is its answer; a crash prints something else, which then says what went wrong. */
function replyOf(output: string): KeepConnectedReply {
  const last = output.trim().split("\n").at(-1) ?? "";
  try {
    return KeepConnectedReply.parse(JSON.parse(last));
  } catch {
    return { ok: false, why: last || "The command that switches it ended without an answer." };
  }
}

/** Taken back by the user, or by something that changes where this computer's server runs. */
class Cancelled extends Error {}

export function createKeepConnected(deps: KeepConnectedDeps): KeepConnected {
  let change: DesktopKeepConnected["change"] = null;
  let failed: DesktopKeepConnected["failed"] = null;
  let cancelling: AbortController | null = null;
  let asking = false;
  /** What the command last said about switching from `on`, for `part`. */
  let checked: { part: ServicePart; on: boolean; why: string | null; at: number } | null = null;
  let checking = false;

  async function run(part: ServicePart, args: string[], signal?: AbortSignal): Promise<string | undefined> {
    const reply = replyOf((await deps.command(part, args, signal)).output);
    if (!reply.ok) throw new Error(reply.why);
    return reply.launcher;
  }

  /** Asks once whether it can be switched, and again after a while when it couldn't. */
  function check(part: ServicePart, on: boolean): void {
    if (checking || change) return;
    if (checked?.part === part && checked.on === on) {
      if (checked.why === null || deps.now() - checked.at < REFUSAL_MS) return;
    }
    checking = true;
    void run(part, on ? ["can-off"] : ["can-on", part])
      .then(
        () => null,
        (error: unknown) => messageOf(error),
      )
      .then((why) => (checked = { part, on, why, at: deps.now() }))
      .finally(() => (checking = false));
  }

  function read(): DesktopKeepConnected | null {
    const part = deps.offered ? deps.part() : null;
    if (!part) return null;
    // While servers stop and start, what the files say changes halfway.
    const on = change ? !change.to : deps.serviceOn(part);
    check(part, on);
    const known = checked?.part === part && checked.on === on ? checked.why : null;
    return {
      on,
      cortexHere: part === "cortex",
      change,
      refusal: change ? null : (deps.unavailable() ?? known),
      failed: change ? null : failed,
      lingerCommand: on && !change ? deps.lingerCommand() : null,
    };
  }

  /** Holds new work off and waits until nothing runs. */
  async function untilQuiet(to: boolean, signal: AbortSignal): Promise<void> {
    for (let quiet = 0, failures = 0; ;) {
      let answer: HoldAnswer | null = null;
      try {
        answer = await deps.hold();
        failures = 0;
      } catch (error) {
        if (++failures >= FAILED_LOOKS) {
          throw new Error(`This computer didn't say whether it still works on anything (${messageOf(error)}).`, {
            cause: error,
          });
        }
      }
      if (signal.aborted) throw new Cancelled();
      if (answer === "tooOld") {
        throw new Error("The background service is from an earlier version. Update this computer first, on this page.");
      }
      if (answer) {
        const { work, agents } = answer === "gone" ? { work: 0, agents: 0 } : answer;
        change = { to, stage: "waiting", work, agents };
        quiet = work === 0 ? quiet + 1 : 0;
        if (quiet >= QUIET_LOOKS) return;
      }
      await deps.sleep(LOOK_MS);
      if (signal.aborted) throw new Cancelled();
    }
  }

  /** The app's own server stops, the service starts, and the app attaches to it; or all is as it was, and why. */
  async function handToService(part: ServicePart, launcher: string): Promise<void> {
    await deps.stop();
    let why: string | null = null;
    try {
      await run(part, ["on", part, launcher]);
    } catch (error) {
      why = messageOf(error);
    }
    const started = await deps.start();
    if (why === null && started !== null) {
      why = started;
      // It runs, but not so that the app can use it.
      await run(part, ["off"]).catch((error: unknown) => (why = `${why} ${messageOf(error)}`));
      await deps.stop();
      await deps.start();
    }
    if (why !== null) throw new Error(why);
  }

  /** The service stops, and the app starts its own server once it is gone; or the service goes on, and why. */
  async function takeFromService(part: ServicePart): Promise<void> {
    await deps.stop();
    let why: string | null = null;
    try {
      await run(part, ["off"]);
    } catch (error) {
      why = messageOf(error);
    }
    const started = await deps.start();
    if (why === null && started !== null) {
      why = started;
      await run(part, ["resume", part]).catch((error: unknown) => (why = `${why} ${messageOf(error)}`));
      await deps.start();
    }
    if (why !== null) throw new Error(why);
  }

  /** Resolves to whether it is switched to `to`. */
  async function switchTo(part: ServicePart, to: boolean, asked: boolean): Promise<boolean> {
    const cancel = new AbortController();
    const { signal } = cancel;
    cancelling = cancel;
    failed = null;
    change = { to, stage: to ? "downloading" : "waiting", work: 0, agents: 0 };
    let held = false;
    try {
      let launcher: string | undefined;
      if (to) {
        // Before the download, which would be for nothing.
        await run(part, ["can-on", part]);
        if (signal.aborted) throw new Cancelled();
        try {
          launcher = await run(part, ["fetch", deps.version], signal);
        } catch (error) {
          throw signal.aborted ? new Cancelled() : error;
        }
        if (!launcher) throw new Error("The download didn't say where it is.");
      } else {
        await run(part, ["can-off"]);
      }
      if (signal.aborted) throw new Cancelled();
      change = { to, stage: "waiting", work: 0, agents: 0 };
      held = true;
      await untilQuiet(to, signal);
      let problem: unknown = null;
      await deps.exclusively(async () => {
        // It may have waited for something that changed what there is to switch.
        if (signal.aborted) throw new Cancelled();
        if (deps.part() !== part || deps.serviceOn(part) === to) throw new Cancelled();
        cancelling = null;
        change = { to, stage: "switching", work: 0, agents: 0 };
        try {
          await (to ? handToService(part, launcher!) : takeFromService(part));
        } catch (error) {
          problem = error;
        }
      });
      if (problem !== null) throw problem;
      return true;
    } catch (error) {
      if (!(error instanceof Cancelled)) {
        failed = { to, why: messageOf(error) };
        deps.onFailed(failed, asked);
      }
      return false;
    } finally {
      if (held) await deps.release().catch(() => {});
      cancelling = null;
      change = null;
      checked = null;
    }
  }

  async function set(on: boolean): Promise<void> {
    const part = deps.offered ? deps.part() : null;
    if (!part || change || asking || deps.unavailable() !== null || deps.serviceOn(part) === on) return;
    if (on) {
      asking = true;
      try {
        if (!(await deps.ask(keepConnectedQuestion(part)))) return;
      } finally {
        asking = false;
      }
      // The dialog may have been open for long.
      if (change || deps.part() !== part || deps.unavailable() !== null || deps.serviceOn(part)) return;
    }
    await switchTo(part, on, true);
  }

  async function turnOn(): Promise<boolean> {
    const part = deps.offered ? deps.part() : null;
    if (!part || change || asking || deps.unavailable() !== null) return false;
    return deps.serviceOn(part) || switchTo(part, true, false);
  }

  return { read, set, turnOn, cancel: () => cancelling?.abort() };
}
