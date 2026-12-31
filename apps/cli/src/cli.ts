import type { Keychain } from "./keychain.ts";

// What the command line touches of the computer it runs on, so that a test brings its own (main.ts has the real ones).

export interface Cli {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  /** The folder relative paths start from. */
  cwd: string;
  /** Where the user's folders are. */
  home: string;
  /** The computer's name, which its key is named after. */
  computer: string;
  /** What was asked for: the only thing on the standard output. */
  out: (text: string) => void;
  /** Everything said about it. */
  say: (text: string) => void;
  /** Whether a person reads along: they wait for a yes as long as it takes. */
  tty: boolean;
  stdin: () => Promise<string>;
  fetch: typeof fetch;
  /** Aborted by Ctrl-C. */
  interrupted: AbortSignal;
  /** Opens an address in the user's browser. False when there is none to open. */
  browse: (url: string) => Promise<boolean>;
  /** Starts a program that goes on by itself. False when it couldn't be started. */
  launch: (command: string, args: readonly string[]) => Promise<boolean>;
  /** The remote called origin of the git checkout a folder is in, as git has it. Null when there is none. */
  gitOrigin: (folder: string) => Promise<string | null>;
  /** Null where there is none that answers. */
  keychain: Keychain | null;
  /** Where this computer's own Cortex and runner are, when it has them. */
  localCortex: string;
  localRunner: string;
  /** How long a command that nobody watches waits before it says how to go on. */
  patienceMs: number;
  /** Between tries to reach a Cortex that went away while a command is followed. */
  retryMs: number;
}

/** What it ends with. Scripts and agents go by these, so a number never changes its meaning. */
export const EXIT = {
  done: 0,
  /** It failed, or the owner said no. */
  failed: 1,
  /** The words typed make no command. */
  usage: 2,
  /** It still waits for a yes on the board, or still runs. */
  waiting: 3,
  /** Not signed in, or Cortex can't be reached. What it was sent as it went away may have run. */
  unreachable: 4,
  /** Ctrl-C. */
  interrupted: 130,
} as const;
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

/** Something to tell the user, and nothing else to do. */
export class CliError extends Error {
  readonly exit: ExitCode;
  /** For `--json`: Cortex's own codes, and a few of the command line's. */
  readonly code: string;
  constructor(message: string, { exit = EXIT.failed, code = "FAILED" }: { exit?: ExitCode; code?: string } = {}) {
    super(message);
    this.name = "CliError";
    this.exit = exit;
    this.code = code;
  }
}

export const usageError = (message: string): CliError => new CliError(message, { exit: EXIT.usage, code: "USAGE" });

/** Resolves after `ms`, or as soon as `signal` says to stop. */
export const pause = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done);
  });
