import { spawn, type ChildProcess } from "node:child_process";

// Ending a child process and everything it started, on every platform. Shared by `claude -p` runs and Sail's
// shell actions.

/**
 * Off Windows each run gets its own process group, so a timeout can end everything it started. Detached groups no
 * longer end with the server's terminal, so the ones still going are ended when the server exits.
 */
export const POSIX_GROUPS = process.platform !== "win32";
export const liveGroups = new Set<number>();
if (POSIX_GROUPS) {
  process.on("exit", () => {
    for (const pid of liveGroups) killGroup(pid);
  });
}

function killGroup(pid: number, signal: NodeJS.Signals = "SIGTERM"): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // Already gone.
  }
}

/**
 * Ends a process this server didn't start (a CLI session in someone's terminal), with its group when it leads one, as a
 * shell's job does.
 */
export function endProcess(pid: number, force: boolean): void {
  if (process.platform === "win32") {
    // A console program has no window to ask, so it is always by force.
    spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => {});
    return;
  }
  const signal = force ? "SIGKILL" : "SIGTERM";
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Already gone.
    }
  }
}

/**
 * Ends a program started without a group of its own (git). On Windows with its tree: the git on PATH there is often a
 * small program that starts the real one, which would go on without it.
 */
export function endChild(child: ChildProcess): void {
  if (process.platform === "win32") killTree(child);
  else child.kill();
}

/**
 * Ends the process and everything it started: an agent's shells and test runs must not outlive a timeout. `force`
 * sends SIGKILL off Windows, for a tree that ignored the first attempt (taskkill /F is forced already).
 */
export function killTree(child: ChildProcess, force = false): void {
  if (child.pid === undefined) {
    child.kill();
  } else if (process.platform === "win32") {
    // child.kill() would end only the cmd.exe shim or claude itself, not the tools it started.
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () =>
      child.kill(),
    );
  } else {
    killGroup(child.pid, force ? "SIGKILL" : "SIGTERM");
  }
}
