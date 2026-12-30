import { spawn, type ChildProcess } from "node:child_process";

// The tries of a new version (ADR 0060). While it is on trial the entry point stays, as the container's first process: nothing
// inside can end that one, so only it can end a version that hangs, and it starts the next try itself.

/** How long one try may take. A large board takes minutes to bring up to date, on a slow disk more. */
const LIMIT_MS = 15 * 60_000;
/** Between two tries, for what the last one left to come to its end. */
const BETWEEN_MS = 5_000;

export interface TrialCommand {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

export interface Trials {
  /**
   * Starts the new version once, and stays above it until it ends. Resolves with `again` when it hasn't shown that it works,
   * or else with the exit code to leave with: it worked and has now ended, or the host stops the container.
   */
  run(command: TrialCommand): Promise<number | "again">;
}

export function createTrials({
  countStart,
  onTrial,
  didntStart,
  limitMs = LIMIT_MS,
  betweenMs = BETWEEN_MS,
  signals = process,
}: {
  countStart: () => void;
  /** Whether the version hasn't shown yet that it works. */
  onTrial: () => boolean;
  /** Keeps why this try was ended. */
  didntStart: (why: string) => void;
  limitMs?: number;
  betweenMs?: number;
  signals?: Pick<NodeJS.EventEmitter, "on">;
}): Trials {
  let stopping = false;
  let child: ChildProcess | null = null;
  let wake = () => {};
  // From the first try on, also between two of them: a first process with no handler of its own doesn't get a stop at all.
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    signals.on(signal, () => {
      stopping = true;
      child?.kill(signal);
      wake();
    });
  }
  const pause = () =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, betweenMs);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  return {
    async run({ file, args, env }) {
      countStart();
      // A group of its own, so that all of it can be ended: the server is under Litestream.
      const started = spawn(file, args, { env, stdio: "inherit", detached: true });
      child = started;
      const endAll = () => {
        try {
          process.kill(-started.pid!, "SIGKILL");
        } catch {
          // All of it is gone, or it never started.
        }
      };
      let late = false;
      const timer = setTimeout(() => {
        if (!onTrial()) return;
        late = true;
        endAll();
      }, limitMs);
      const code = await new Promise<number>((resolve) => {
        started.once("error", (error) => {
          console.error(error.message);
          resolve(1);
        });
        started.once("exit", (status) => resolve(status ?? 1));
      });
      clearTimeout(timer);
      child = null;
      // A server whose Litestream died goes on without it, on the data the next one is to have.
      endAll();
      if (late) didntStart(`it hadn't started after ${Math.round(limitMs / 60_000)} minutes`);
      if (stopping || !onTrial()) return code;
      await pause();
      return stopping ? 0 : "again";
    },
  };
}
