/** What ends this process by itself, and would leave what it stopped stopped. SIGHUP is a closed terminal. */
const ENDS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * Stops processes, as a computer that sleeps would, and returns what lets them go on. They also go on when this process
 * ends meanwhile, by an error, by Ctrl-C or because it is told to: a stopped process ignores what asks it to end, so one
 * left behind stays until somebody finds it. One that has ended by itself is left out. Not on Windows, which has no such
 * signal.
 */
export function pauseProcesses(pids: readonly number[]): () => void {
  const paused = new Set<number>();
  const goOn = () => {
    for (const pid of paused) {
      try {
        process.kill(pid, "SIGCONT");
      } catch {
        // Ended meanwhile, and the others are still to go on.
      }
    }
    // Its number may be another process's later.
    paused.clear();
    process.off("exit", goOn);
    for (const signal of ENDS) process.off(signal, end);
  };
  const end = (signal: NodeJS.Signals) => {
    goOn();
    // With nobody listening any more, this ends the process as it would have.
    process.kill(process.pid, signal);
  };
  // Before the first is stopped, as stopping a later one may fail. A signal nobody listens to ends it with no `exit`.
  process.on("exit", goOn);
  for (const signal of ENDS) process.on(signal, end);
  try {
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGSTOP");
        paused.add(pid);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
  } catch (error) {
    goOn();
    throw error;
  }
  return goOn;
}
