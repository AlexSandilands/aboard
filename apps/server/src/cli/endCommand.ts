/** The parts of `process` that ending a one-shot command touches; tests pass a fake. */
export interface CommandProcess {
  /** Set when running as an Electron utilityProcess, run by the desktop app. */
  parentPort?: unknown;
  stdout: FlushableStream;
  stderr: FlushableStream;
  exitCode?: number | string | null | undefined;
  exit(code: number): void;
}

interface FlushableStream {
  write(chunk: string, callback: (error?: Error | null) => void): boolean;
}

/**
 * Ends a one-shot command (`connect status`, `service install`, `old-boards export`, ...) with `code`.
 *
 * From a terminal it only sets the exit code, and Node exits once the loop is empty. In an Electron utilityProcess the
 * parent port keeps the loop alive, so the process would sit there until the app's timeout killed it (a minute on the
 * first-run page, an hour for an export): there it exits itself, but only once stdout and stderr have flushed, since
 * the app parses what the command printed and pipes are asynchronous on Windows.
 */
export async function endCommand(code: number, proc: CommandProcess = process): Promise<void> {
  proc.exitCode = code;
  if (proc.parentPort === undefined) return;
  // An empty write calls back once every write queued before it is out.
  await Promise.all([flushed(proc.stdout), flushed(proc.stderr)]);
  proc.exit(code);
}

function flushed(stream: FlushableStream): Promise<void> {
  return new Promise((resolve) => {
    // A broken pipe is nothing to wait for: exit with the command's code all the same.
    stream.write("", () => resolve());
  });
}
