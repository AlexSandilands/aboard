import {
  BRAND,
  KeepConnectedReply,
  type CortexBusyReply,
  type DesktopKeepConnected,
  type ServicePart,
} from "@repo/contracts";
import type { HoldAnswer } from "./keepConnected.logic.ts";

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

/**
 * How the first run's choice ended. `cancelled`: the user took it back. `interrupted`: the app did, or something else was
 * in the way, so it is still to be done.
 */
export type TurnedOn = "on" | "failed" | "cancelled" | "interrupted";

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
  /** What a stop of this computer's Cortex would cut off. Asked only where it is here; null when it can't say. */
  cortexBusy: () => Promise<CortexBusyReply | null>;
  release: () => Promise<void>;
  /** Runs `work` with nothing else starting, stopping or switching this computer's server; a quit waits for it. */
  exclusively: (work: () => Promise<void>) => Promise<void>;
  /** Stops the app's own server, or lets go of the service's. */
  stop: () => Promise<void>;
  /** Starts the app's own server, or attaches to the service's where that is on. Resolves to why it didn't, or null. */
  start: () => Promise<string | null>;
  /** A switch came to nothing. `asked` is false for the first run's, which nobody is watching. */
  onFailed: (failure: NonNullable<DesktopKeepConnected["failed"]>, asked: boolean) => void;
  sleep: (ms: number) => Promise<unknown>;
  now: () => number;
}

export interface KeepConnected {
  /** For the page; null where it isn't offered. */
  read: () => DesktopKeepConnected | null;
  /** Switches it, asking the user before it is turned on. Resolves once that is done, taken back or has failed. */
  set: (on: boolean) => Promise<void>;
  /** Turns it on without asking, as the first run's choice was the answer. */
  turnOn: () => Promise<TurnedOn>;
  /** Takes back a switch that hasn't begun to stop servers, for the user or for something the app does. */
  cancel: (by: "user" | "app") => void;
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
      ? `A background service will run this computer's server from now on, also while the app is closed: your boards ` +
        `stay available to every device that uses them, and tasks go on.`
      : `A background service will connect this computer to your server from now on, also while the app is closed: ` +
        `tasks start and go on here.`;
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

/** It failed, and so did starting again what ran before: this computer has no server now. */
class LeftStopped extends Error {}

/** Two reasons as sentences after each other; the first may be a program's words, without a full stop. */
const andThen = (why: string, more: string): string => `${why.replace(/[.\s]+$/, "")}. ${more}`;

const NOTHING = { work: 0, agents: 0, busy: null };

/** What a stop would cut off now. */
type Running = { work: number; agents: number } & Pick<CortexBusyReply, "busy">;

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

  /** Holds new work off, and says what a stop would cut off now. */
  async function look(part: ServicePart): Promise<Running | "tooOld" | "updating"> {
    const [answer, cortex] = await Promise.all([deps.hold(), part === "cortex" ? deps.cortexBusy() : null]);
    if (answer === "tooOld" || answer === "updating") return answer;
    const { work, agents } = answer === "gone" ? { work: 0, agents: 0 } : answer;
    // Cortex counts what runs on this computer too, so the two aren't added up.
    return { work: Math.max(work, cortex?.work ?? 0), agents, busy: cortex?.busy ?? null };
  }

  /** Waits until nothing runs, with new work held off. */
  async function untilQuiet(part: ServicePart, to: boolean, signal: AbortSignal): Promise<void> {
    for (let quiet = 0, failures = 0; ;) {
      let answer: Awaited<ReturnType<typeof look>> | null = null;
      try {
        answer = await look(part);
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
      if (answer === "updating") {
        throw new Error("The background service is being updated. Try again once that is done.");
      }
      if (answer) {
        // Not one to wait for with new work held off: it is the owner's to finish.
        if (answer.busy && !answer.busy.passes) throw new Error(answer.busy.why);
        change = { to, stage: "waiting", ...answer, busy: answer.busy?.why ?? null };
        quiet = answer.work === 0 && answer.busy === null ? quiet + 1 : 0;
        if (quiet >= QUIET_LOOKS) return;
      }
      await deps.sleep(LOOK_MS);
      if (signal.aborted) throw new Cancelled();
    }
  }

  /** Starts again what ran before, and throws why it had to. */
  async function goBack(part: ServicePart, to: boolean, why: string): Promise<void> {
    const again = await deps.start();
    // What couldn't be undone may have come to work after all.
    if (again === null && deps.serviceOn(part) === to) return;
    if (again === null) throw new Error(why);
    throw new LeftStopped(andThen(why, `This computer's server didn't start again either: ${again.split("\n")[0]}`));
  }

  /** The app's own server stops, the service starts, and the app attaches to it; or all is as it was, and why. */
  async function handToService(part: ServicePart, launcher: string): Promise<void> {
    await deps.stop();
    try {
      await run(part, ["on", part, launcher]);
    } catch (error) {
      return goBack(part, true, messageOf(error));
    }
    let why = await deps.start();
    if (why === null) return;
    // It runs, but not so that the app can use it.
    await run(part, ["off"]).catch((error: unknown) => (why = andThen(why!, messageOf(error))));
    await deps.stop();
    return goBack(part, true, why);
  }

  /** The service stops, and the app starts its own server once it is gone; or the service goes on, and why. */
  async function takeFromService(part: ServicePart): Promise<void> {
    await deps.stop();
    try {
      await run(part, ["off"]);
    } catch (error) {
      return goBack(part, false, messageOf(error));
    }
    let why = await deps.start();
    if (why === null) return;
    await run(part, ["resume", part]).catch((error: unknown) => (why = andThen(why!, messageOf(error))));
    return goBack(part, false, why);
  }

  async function switchTo(part: ServicePart, to: boolean, asked: boolean): Promise<TurnedOn> {
    const cancel = new AbortController();
    const { signal } = cancel;
    cancelling = cancel;
    failed = null;
    change = { to, stage: to ? "downloading" : "waiting", ...NOTHING };
    let held = false;
    try {
      let launcher: string | undefined;
      // Before the download, which would be for nothing. One that can't be told now is asked again before anything stops.
      const cortex = part === "cortex" ? await deps.cortexBusy().catch(() => null) : null;
      if (cortex?.busy && !cortex.busy.passes) throw new Error(cortex.busy.why);
      if (to) {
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
      change = { to, stage: "waiting", ...NOTHING };
      held = true;
      let problem: unknown = null;
      /** Whether it came to it: false when something has begun since the wait. */
      const attempt = async (): Promise<boolean> => {
        let switched = false;
        await deps.exclusively(async () => {
          // It may have waited for something that changed what there is to switch, or that has begun since: boards the user
          // brings into Cortex aren't held off as new work is.
          const now = await look(part).catch(() => null);
          if (signal.aborted) throw new Cancelled();
          if (deps.part() !== part || deps.serviceOn(part) === to) throw new Cancelled();
          if (now === null || typeof now === "string" || now.work > 0 || now.busy !== null) return;
          switched = true;
          cancelling = null;
          change = { to, stage: "switching", ...NOTHING };
          try {
            await (to ? handToService(part, launcher!) : takeFromService(part));
          } catch (error) {
            problem = error;
          }
        });
        return switched;
      };
      do await untilQuiet(part, to, signal);
      while (!(await attempt()));
      if (problem !== null) throw problem;
      return "on";
    } catch (error) {
      if (error instanceof Cancelled) return signal.reason === "user" ? "cancelled" : "interrupted";
      failed = { to, why: messageOf(error), stopped: error instanceof LeftStopped };
      deps.onFailed(failed, asked);
      return "failed";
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

  async function turnOn(): Promise<TurnedOn> {
    if (!deps.offered) return "failed";
    const part = deps.part();
    if (!part || change || asking || deps.unavailable() !== null) return "interrupted";
    return deps.serviceOn(part) ? "on" : switchTo(part, true, false);
  }

  return { read, set, turnOn, cancel: (by) => cancelling?.abort(by) };
}
