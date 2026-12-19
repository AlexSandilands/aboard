import { AsyncLocalStorage } from "node:async_hooks";
import { inspect } from "node:util";

// The server's log lines (docs/features/fleet.md#logs): each one stamped with the time in ISO UTC and, for a
// server sharing another's process and log (Cortex's runner, a board of several), a prefix such as `[runner]`. Installed only by a running server, so a
// one-shot command's output (`--version`, which self-update compares exactly, or `pair --json`) stays as printed.

const LEVELS = ["log", "info", "warn", "error", "debug"] as const;
type Level = (typeof LEVELS)[number];
type LogTarget = Pick<Console, Level>;

const MASK = "***";

/** What would hand someone a credential, in the order applied. */
const SECRETS: ReadonlyArray<readonly [RegExp, string]> = [
  // `https://user:token@host`: whatever comes before the `@`.
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]+@/gi, `$1${MASK}@`],
  // A T3 pairing link (`…/pair#token=…`), and any token or secret passed in a URL.
  [/([#?&](?:token|access_token|code|secret|password)=)[^&\s"']+/gi, `$1${MASK}`],
  [/\bBearer\s+[^\s"',]+/gi, `Bearer ${MASK}`],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, MASK],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, MASK],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, MASK],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, MASK],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, MASK],
];

/** `text` with credentials in URLs, bearer tokens, pairing links and API keys masked. */
export function scrub(text: string): string {
  return SECRETS.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), text);
}

const scope = new AsyncLocalStorage<string>();

/**
 * Runs `fn` so that every line logged from what it starts (its timers, requests and pollers too) carries `prefix`:
 * how Cortex's runner's lines are told from Cortex's in the log they share.
 */
export function withLogPrefix<T>(prefix: string, fn: () => T): T {
  return scope.run(prefix, fn);
}

/** A string or an error (its message and stack, as the console would print it) scrubbed; anything else as it is. */
function scrubArg(arg: unknown): unknown {
  if (typeof arg === "string") return scrub(arg);
  if (arg instanceof Error) return scrub(inspect(arg));
  return arg;
}

const installed = new WeakMap<LogTarget, () => void>();

/**
 * Stamps every line `target` (the console) writes with the time in ISO UTC, a scope's prefix, and string and error
 * arguments scrubbed. Installing twice stamps once. Returns the undo, for tests.
 */
export function installLogStamp(target: LogTarget = console, now: () => Date = () => new Date()): () => void {
  const existing = installed.get(target);
  if (existing) return existing;
  const originals = Object.fromEntries(LEVELS.map((level) => [level, target[level]])) as LogTarget;
  for (const level of LEVELS) {
    const write = originals[level].bind(target);
    target[level] = (...args: unknown[]) => {
      const prefix = scope.getStore();
      const head = prefix ? `${now().toISOString()} ${prefix}` : now().toISOString();
      const [first, ...rest] = args.map(scrubArg);
      // Joined to a string first argument, so a format string (`%s`) still formats.
      if (typeof first === "string") write(`${head} ${first}`, ...rest);
      else write(head, ...(args.length > 0 ? [first, ...rest] : []));
    };
  }
  const undo = () => {
    Object.assign(target, originals);
    installed.delete(target);
  };
  installed.set(target, undo);
  return undo;
}
