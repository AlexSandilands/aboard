import { setTimeout as sleep } from "node:timers/promises";
import { BRAND } from "@repo/contracts";

// How the server's process ends (docs/features/fleet.md#how-the-process-ends). `process.exit` waits for Node's file threads, and
// one in a call that never returns (a dead network drive, a macOS pop-up nobody answers) would keep the process for good:
// gone from its port, yet in the way of the service that wants to start it again.

/** How long calls still on the file threads get. launchd gives a whole stop 25 seconds (osService/definitions.ts). */
const WAIT_MS = 2_000;
const LOOK_MS = 50;
/** How long a process that asked itself to stop may outlive that, as Electron may take the signal for its own. */
const TERM_MS = 1_000;

/** File calls and DNS lookups: what `process.exit` waits for that may not end in any time worth waiting. */
const ON_A_THREAD = /^(?:FSReq|CloseReq|GetAddrInfoReq|GetNameInfoReq)/;
const stillGoing = (): string[] => process.getActiveResourcesInfo().filter((name) => ON_A_THREAD.test(name));

export interface EndOptions {
  /** How long calls still going get; none for a process that mustn't go on. */
  waitMs?: number;
  /** The folders known to be read right now, to name in the log. */
  folders?: () => string[];
}

let ending: Promise<void> | null = null;

/**
 * Ends this process with `code`, whatever its file threads are doing; the first call decides. Close everything before it.
 * With a call still going after the wait it ends by a signal instead, whose `exit` handlers it runs itself and which has no code: a
 * failure by SIGKILL, for which systemd and launchd start the service again as they do for the code, and a stop that was
 * asked for (0) by SIGTERM, which systemd takes for a clean end.
 */
export function endThisProcess(code: number, options: EndOptions = {}): Promise<void> {
  ending ??= end(code, options);
  return ending;
}

async function end(code: number, { waitMs = WAIT_MS, folders = () => [] }: EndOptions): Promise<void> {
  const deadline = Date.now() + waitMs;
  let stuck = stillGoing();
  while (stuck.length > 0 && Date.now() < deadline) {
    await sleep(LOOK_MS);
    stuck = stillGoing();
  }
  if (stuck.length === 0) process.exit(code);

  const read = folders();
  console.warn(
    `[${BRAND.id}] ending without waiting for what never answered: ${stuck.join(", ")}` +
      (read.length > 0 ? `, reading ${read.join(", ")}` : ""),
  );
  // A signal runs none of these handlers, and one of them ends the child processes.
  try {
    process.emit("exit", code);
  } catch (error) {
    console.error(`[${BRAND.id}] an exit handler failed:`, error);
  }
  if (code === 0) {
    process.removeAllListeners("SIGTERM");
    process.kill(process.pid, "SIGTERM");
    await sleep(TERM_MS);
  }
  process.kill(process.pid, "SIGKILL");
  // Still here: the first process of a container, which gets no such signal from itself. Becoming another program ends
  // the threads too.
  process.execve?.("/bin/sh", ["sh", "-c", `exit ${code}`], {});
}

/** How long a process that starts again may take to close. */
const CLOSE_MS = 60_000;

/**
 * Closes, then ends the process with `code`. For a process to be started again (not 0), closing has a limit: what can't be
 * closed by then ends with it. A stop that was asked for is limited by whoever asked.
 */
export async function closeAndEnd(
  close: () => Promise<void>,
  code: number,
  { closeMs = CLOSE_MS, ...options }: EndOptions & { closeMs?: number } = {},
): Promise<void> {
  if (code !== 0) {
    setTimeout(() => {
      console.warn(`[${BRAND.id}] not everything closed in ${closeMs / 1000} seconds: ending without it`);
      void endThisProcess(code, options);
    }, closeMs);
  }
  try {
    await close();
  } catch (error) {
    console.error(`[${BRAND.id}] couldn't close all of it before ending:`, error);
  }
  await endThisProcess(code, options);
}
