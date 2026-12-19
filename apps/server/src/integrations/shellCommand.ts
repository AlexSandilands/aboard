import { captureProcess } from "./captureProcess.ts";
import { childEnvironment } from "./childEnv.ts";

// Sail's shell actions: a command the user wrote, run in a project's folder. Task values reach it only as
// environment variables, never in the command line.
//
// Off Windows the command runs in /bin/sh, which expands "$VAR" after parsing, so a value can't become syntax. On
// Windows it runs in PowerShell, not cmd.exe: cmd expands %VAR% before it parses the line, so a task title with
// `& …` in it would run as a command whatever the quoting. PowerShell's $env:VAR is a value, like sh's. One hole
// stays, and it is Windows': Windows PowerShell doesn't escape quotes in the arguments it passes to programs, and a
// .cmd or .bat program (npm, pnpm, npx) parses them again in cmd.exe, so a command that passes a value as an
// argument is injectable. The guide and the editor say so; nothing here can prevent it.

/** How much of the output a run keeps: the end, where errors usually are. */
export const SHELL_OUTPUT_TAIL = 4_000;

/** Where a cloud server sends a command or a script that no machine holds a task for. */
export interface SentWork {
  machineId: string;
  projectId: string;
}

export interface ShellRequest {
  command: string;
  cwd: string;
  /** The task it runs for, when it has one: a task a connected machine holds runs there, in that machine's checkout. */
  taskId?: string | null;
  /** On a cloud server, for work without a held task: the machine and the project it runs in there (ADR 0032). */
  sentTo?: SentWork;
  /** Added to the server's environment, after the board's own variables are taken out. */
  env: Record<string, string>;
  timeoutMs: number;
  /** Ends the command and what it started when aborted. */
  signal?: AbortSignal;
  /** Sent to a machine: asked before each try, and nothing more is sent once it says no (its automation went off). */
  stillWanted?: () => boolean;
}

export interface ShellResult {
  /** Null when it was killed (a timeout) or ended by a signal. */
  exitCode: number | null;
  /** The tail of stdout and stderr, interleaved as they came. */
  output: string;
  timedOut: boolean;
}

export type RunShell = (request: ShellRequest) => Promise<ShellResult>;

/**
 * The PowerShell script that runs a command and exits with its status: a failing native program's exit code, 1 for
 * a failing cmdlet, else 0 (PowerShell's own `-Command` exit code would lose the program's).
 */
export function powershellScript(command: string): string {
  return [
    // Progress records would reach stderr as CLIXML.
    "$ProgressPreference = 'SilentlyContinue'",
    "try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}",
    command,
    "$__sailOk = $?",
    "if (-not $__sailOk) { if ($LASTEXITCODE -is [int] -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE } else { exit 1 } }",
    "exit 0",
  ].join("\n");
}

/** The program and arguments that run `command`. Encoded for PowerShell, so no quoting reaches its command line. */
export function shellInvocation(command: string, platform: NodeJS.Platform = process.platform): [string, string[]] {
  if (platform === "win32") {
    const encoded = Buffer.from(powershellScript(command), "utf16le").toString("base64");
    return [
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
    ];
  }
  return ["/bin/sh", ["-c", command]];
}

export const runShellCommand: RunShell = async (request) => {
  const [exe, args] = shellInvocation(request.command);
  const { exitCode, output, timedOut } = await captureProcess({
    exe,
    args,
    cwd: request.cwd,
    env: childEnvironment(request.env),
    timeoutMs: request.timeoutMs,
    tail: SHELL_OUTPUT_TAIL,
    ...(request.signal ? { signal: request.signal } : {}),
  });
  return { exitCode, output, timedOut };
};
