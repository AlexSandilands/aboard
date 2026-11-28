import type { PackageManager } from "@repo/contracts";
import { type MachineOs } from "@repo/contracts";
import { shQuote } from "../terminal.ts";

// The one script that says what a CLI session on a machine would find (docs/features/remote-machines.md#ready-for):
// tmux, each CLI on a login shell's PATH, the OS and its package manager, and for a session about to open its folder
// and tmux session. The runner runs it itself for the card; the board runs it over ssh just before a session opens
// (remotePreflight). It is POSIX sh with no double quote, so it crosses cmd.exe on a Windows board and reads the same
// whether the login shell ssh hands it to is a POSIX shell or fish (loginShellQuote).

/**
 * Where a login shell on the machine may not look but a CLI installer puts things. A non-interactive ssh command
 * reads less of the user's shell setup than a terminal does.
 */
export const EXTRA_PATH = "$HOME/.local/bin:$HOME/bin:$HOME/.npm-global/bin:/opt/homebrew/bin:/usr/local/bin";

export interface CheckScriptInput {
  /** The CLIs to look for, by an id to report them under and the command's name. */
  clis?: ReadonlyArray<{ id: string; exe: string }>;
  /** A folder that must exist. */
  cwd?: string;
  /** A tmux session to report as open while its CLI still runs, and the option set once that CLI has exited. */
  tmuxSession?: { name: string; endedOption: string };
}

/** Package managers in the order they are looked for: the system's own before Homebrew, which Linux may have too. */
const PACKAGE_MANAGERS: ReadonlyArray<[command: string, manager: PackageManager]> = [
  ["pacman", "pacman"],
  ["apt-get", "apt"],
  ["dnf", "dnf"],
  ["zypper", "zypper"],
  ["apk", "apk"],
  ["brew", "brew"],
];

/** The script: one `key=value` line per finding, and `checked` last, so a script cut short is told from a refusal. */
export function machineCheckScript(input: CheckScriptInput): string {
  const lines = [
    `PATH=${EXTRA_PATH}:$PATH; export PATH`,
    `if command -v tmux >/dev/null 2>&1; then echo tmux=yes; else echo tmux=no; fi`,
    ...(input.cwd ? [`test -d ${shQuote(input.cwd)} || echo folder=no`] : []),
    ...(input.clis ?? []).map(
      ({ id, exe }) =>
        `if command -v ${shQuote(exe)} >/dev/null 2>&1; then echo cli.${id}=yes; else echo cli.${id}=no; fi`,
    ),
    ...(input.tmuxSession
      ? [
          // Open only while the CLI runs in it: once it has exited, the session's shell is all that is left.
          `tmux has-session -t ${shQuote(`=${input.tmuxSession.name}`)} 2>/dev/null && ` +
            `{ tmux show-options -qv -t ${shQuote(`=${input.tmuxSession.name}`)} ${input.tmuxSession.endedOption} | grep -qx 1 || echo open; }`,
        ]
      : []),
    // In a subshell, so what os-release sets stays there.
    `if test -r /etc/os-release; then ( . /etc/os-release; echo os.id=$ID; echo os.name=$PRETTY_NAME ); ` +
      `elif test $(uname -s) = Darwin; then echo os.id=macos; echo os.name=macOS $(sw_vers -productVersion 2>/dev/null); fi`,
    `for pm in ${PACKAGE_MANAGERS.map(([command]) => command).join(" ")}; do ` +
      `command -v $pm >/dev/null 2>&1 && { echo pm=$pm; break; }; done`,
    `echo checked`,
  ];
  return lines.join("; ");
}

export interface MachineCheck {
  /** The script ran to its end. */
  checked: boolean;
  /** Null when it wasn't looked for. */
  tmux: boolean | null;
  /** False when the folder asked about doesn't exist. */
  folder: boolean;
  /** Each CLI looked for, by its id. */
  clis: Record<string, boolean>;
  /** The tmux session asked about is open with its CLI still running. */
  open: boolean;
  os: MachineOs | null;
}

/** What the script printed, read back. Lines it doesn't know are skipped. */
export function parseMachineCheck(out: string): MachineCheck {
  const result: MachineCheck = { checked: false, tmux: null, folder: true, clis: {}, open: false, os: null };
  let id: string | null = null;
  let name: string | null = null;
  let packageManager: PackageManager | null = null;
  for (const raw of out.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "checked") result.checked = true;
    else if (line === "open") result.open = true;
    else if (line === "folder=no") result.folder = false;
    else if (line === "tmux=yes" || line === "tmux=no") result.tmux = line === "tmux=yes";
    else if (line.startsWith("cli.")) {
      const match = /^cli\.([\w-]+)=(yes|no)$/.exec(line);
      if (match) result.clis[match[1]!] = match[2] === "yes";
    } else if (line.startsWith("os.id=")) id = line.slice(6).trim().slice(0, 64) || null;
    else if (line.startsWith("os.name=")) name = line.slice(8).trim().slice(0, 200) || null;
    else if (line.startsWith("pm=")) {
      const command = line.slice(3).trim();
      packageManager = PACKAGE_MANAGERS.find(([c]) => c === command)?.[1] ?? null;
    }
  }
  if (id || name || packageManager) result.os = { id, name, packageManager };
  return result;
}
