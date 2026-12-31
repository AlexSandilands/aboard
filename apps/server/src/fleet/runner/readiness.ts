import { spawn } from "node:child_process";
import { userInfo } from "node:os";
import {
  AGENT_HARNESSES,
  AgentHarness,
  installFix,
  type MachineOs,
  type MachineReadinessItem,
  type MachineSudo,
  type ProviderId,
} from "@repo/contracts";
import { track } from "../../integrations/loopMonitor.ts";
import { remoteSh } from "../../integrations/remoteTerminal.ts";
import { EXTRA_PATH, machineCheckScript, parseMachineCheck } from "./checkScript.ts";
import type { ProbeResult } from "./logins.ts";

// What a CLI session on this runner's machine would find (docs/features/fleet.md#ready-for): tmux and each
// CLI in use, on the PATH of the user's shell started the way sshd starts it, and the OS for the fix commands. Checked at
// most once a minute while something is missing and every five minutes while nothing is, like the logins; the board adds whether it can log in over ssh, which only it can tell.

const CHECK_TIMEOUT_MS = 15_000;
const CACHE_MS = 60_000;
/** How long an answer with nothing missing is believed: each check starts a login shell, on an idle machine too. */
const READY_CACHE_MS = 5 * 60_000;
/**
 * How long what sudo does is believed. A `sudo -n` that wants a password is logged as a failed attempt (auth.log),
 * so it isn't asked every minute; Fix with agent asks it afresh before it starts.
 */
const SUDO_CACHE_MS = 30 * 60_000;
const SUDO_TIMEOUT_MS = 5_000;

/**
 * Whether this user can become root without a password: sudo for anything (`-n true`) or for some commands (`-n -l`
 * lists them without one only when an entry is NOPASSWD), doas with `nopass`, or a group whose socket is root
 * (docker, lxd, incus). `-n` never prompts, and stdin is closed so nothing could be typed. `none`: neither sudo nor doas
 * is there.
 */
export const SUDO_CHECK_SCRIPT = [
  "r=asks; found=",
  "if command -v sudo >/dev/null 2>&1; then found=1; " +
    "if sudo -n true </dev/null >/dev/null 2>&1 || sudo -n -l </dev/null >/dev/null 2>&1; then r=passwordless; fi; fi",
  "if command -v doas >/dev/null 2>&1; then found=1; if doas -n true </dev/null >/dev/null 2>&1; then r=passwordless; fi; fi",
  "for g in $(id -Gn 2>/dev/null); do case $g in docker|lxd|incus-admin) r=passwordless;; esac; done",
  'if test -z "$found" && test $r = asks; then r=none; fi',
  "echo sudo=$r",
].join("; ");

export function parseSudoCheck(stdout: string): MachineSudo | null {
  const match = /^sudo=(passwordless|asks|none)$/m.exec(stdout);
  return (match?.[1] as MachineSudo | undefined) ?? null;
}

export interface Readiness {
  os: MachineOs | null;
  items: MachineReadinessItem[];
  /** What sudo does there (SUDO_CHECK_SCRIPT); null on Windows or when it couldn't tell. */
  sudo: MachineSudo | null;
}

export interface ReadinessProbes {
  /**
   * Runs the check script as a session would: through the user's own shell, which runs `sh -lc` with it. `code` is
   * null when it was killed or couldn't start.
   */
  run(script: string, timeoutMs: number): Promise<ProbeResult>;
  platform: NodeJS.Platform;
  /** The user's login shell; their account's by default, as sshd uses. */
  shell: string;
  /** What the session's environment is made from (`HOME`, `USER`, …): the runner's own by default. */
  env: NodeJS.ProcessEnv;
}

export interface ReadinessDetector {
  /**
   * Checked now or within the last minute (READY_CACHE_MS when nothing was missing), waiting at most `maxWaitMs`; past
   * that the last answer (or null).
   */
  within(maxWaitMs: number): Promise<Readiness | null>;
  /**
   * The providers the board says something would run here; undefined (a board from before) checks every one added
   * and on in this machine's settings.
   */
  setConfiguredProviders(ids: readonly ProviderId[] | undefined): void;
  /** Drops what was found, so the next read checks again: after a fix ran. */
  forget(): void;
  /** Checks what sudo does now, past any cached answer. */
  sudoNow(): Promise<MachineSudo | null>;
  /** The user's login shell, which a session (and so a fix) runs in. */
  readonly shell: string;
}

/** The checks' last answers, which the stores of one runner share: by the CLIs looked for, as each board has its own. */
export interface ReadinessChecks {
  found: Map<string, { at: number; value: Promise<Readiness>; ready: boolean }>;
  sudo: { at: number; value: Promise<MachineSudo | null> } | null;
}

export const newReadinessChecks = (): ReadinessChecks => ({ found: new Map(), sudo: null });

export interface ReadinessOptions {
  /** The providers added and on in this machine's settings (the board's, as last sent). */
  enabledProviders: () => readonly ProviderId[];
  now?: () => number;
  /** How long the check script and the sudo check may run; a test of a hung shell shortens them. */
  timeouts?: { checkMs: number; sudoMs: number };
  /**
   * Items read afresh at each read, outside the minute's cache, as they cost a few lstats and a repair should show at
   * once: T3 Code's Antigravity skill links.
   */
  liveItems?: () => MachineReadinessItem[];
  /** Shared with the machine's other stores, on a runner; this one's own unless set. */
  checks?: ReadinessChecks;
}

/**
 * A login `sh` with the little sshd gives a session (no service PATH, no agent's variables), so it finds what an ssh
 * session would and no more.
 */
export function loginShellEnvironment(base: NodeJS.ProcessEnv): Record<string, string> {
  // sshd's own variables too: a bash built to read .bashrc for a command under sshd (Debian's) looks for them, so it
  // reads it here exactly when it would in a session.
  const env: Record<string, string> = {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    SSH_CLIENT: "127.0.0.1 0 22",
    SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 22",
  };
  for (const key of ["HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TMPDIR"]) {
    const value = base[key];
    if (value) env[key] = value;
  }
  return env;
}

/** The user's login shell, from their account, else `$SHELL`, else sh. */
function userShell(env: NodeJS.ProcessEnv): string {
  try {
    const shell = userInfo().shell;
    if (shell) return shell;
  } catch {
    // No account entry: fall back to the environment.
  }
  return env.SHELL || "/bin/sh";
}

/**
 * sshd runs a command through the user's shell (`$SHELL -c`), which reads its own startup files first (fish's
 * config.fish, zsh's .zshenv, and .bashrc where bash is built to read it under sshd), so the PATH they set reaches the `sh -lc` a session runs. The
 * check does the same, with the script quoted the way a session's is (remoteSh), so it finds what a session would.
 */
const loginShellRunner =
  (shell: string, base: NodeJS.ProcessEnv): ReadinessProbes["run"] =>
  (script, timeoutMs) =>
    runShell(shell, ["-c", remoteSh(script)], loginShellEnvironment(base), timeoutMs);

/**
 * Runs the user's shell, for as long as it may take. With `until`, only until its output matches that: something a startup
 * file left running may hold the pipes open long after.
 */
const runShell = (
  shell: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  until?: RegExp,
): Promise<ProbeResult> =>
  new Promise((resolve) => {
    // Its own process group, so a timeout ends the `sh -lc` (and anything a startup file started) with the shell.
    const child = spawn(shell, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...env, SHELL: shell },
      windowsHide: true,
      detached: true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const done = (code: number | null, err = stderr) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Nor does this process, to exit, for what still holds them.
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ code, stdout, stderr: err });
    };
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      // A grandchild may still hold the pipes open: the answer doesn't wait for them.
      done(null);
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (!until?.test(stdout)) return;
      child.kill("SIGKILL");
      done(0);
    });
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.once("error", (error) => done(null, error.message));
    child.once("close", (code) => done(code));
  });

const item = (
  id: string,
  state: MachineReadinessItem["state"],
  detail: string | null = null,
  fix: MachineReadinessItem["fix"] = null,
): MachineReadinessItem => ({ id, group: "cli", state, detail, fix });

export function createReadinessDetector(
  options: ReadinessOptions,
  overrides: Partial<ReadinessProbes> = {},
): ReadinessDetector {
  const now = options.now ?? Date.now;
  const { checkMs, sudoMs } = options.timeouts ?? { checkMs: CHECK_TIMEOUT_MS, sudoMs: SUDO_TIMEOUT_MS };
  const env = overrides.env ?? process.env;
  const shell = overrides.shell ?? userShell(env);
  const probes: ReadinessProbes = {
    run: overrides.run ?? loginShellRunner(shell, env),
    platform: overrides.platform ?? process.platform,
    shell,
    env,
  };
  let configured: readonly ProviderId[] | undefined;
  const checks = options.checks ?? newReadinessChecks();

  const sudoCheck = (): Promise<MachineSudo | null> => {
    if (probes.platform === "win32") return Promise.resolve(null);
    const value = probes
      .run(SUDO_CHECK_SCRIPT, sudoMs)
      .then((result) => parseSudoCheck(result.stdout))
      .catch(() => null);
    checks.sudo = { at: now(), value };
    return value;
  };
  const sudo = (): Promise<MachineSudo | null> =>
    checks.sudo && now() - checks.sudo.at <= SUDO_CACHE_MS ? checks.sudo.value : sudoCheck();
  let last: Readiness | null = null;

  const harnesses = (): AgentHarness[] => {
    const ids = new Set(configured ?? options.enabledProviders());
    return AgentHarness.options.filter((h) => ids.has(h));
  };

  const detect = async (clis: readonly AgentHarness[]): Promise<Readiness> => {
    if (probes.platform === "win32") {
      // Sessions there would run in tmux, which Windows doesn't have.
      return {
        os: { id: "windows", name: "Windows", packageManager: null },
        sudo: null,
        items: [
          item(
            "tmux",
            "missing",
            "CLI sessions on a machine run in tmux, which Windows doesn't have. Start a T3 Code thread there instead.",
          ),
          ...clis.map((h) => item(`cli:${h}`, "unknown", "Not checked: CLI sessions don't open on Windows.")),
        ],
      };
    }
    const script = machineCheckScript({ clis: clis.map((h) => ({ id: h, exe: AGENT_HARNESSES[h].cli })) });
    const checking = probes.run(script, checkMs);
    // Alongside the check, so a hung one doesn't hold it up.
    const sudoFound = sudo();
    const result = await checking;
    const found = parseMachineCheck(result.stdout);
    if (!found.checked) {
      const why = result.code === null ? "didn't finish" : "failed";
      const detail = `A login shell's check ${why}${result.stderr.trim() ? `: ${result.stderr.trim().split("\n").at(-1)}` : ""}.`;
      return {
        os: found.os,
        sudo: await sudoFound,
        items: [item("tmux", "unknown", detail), ...clis.map((h) => item(`cli:${h}`, "unknown", detail))],
      };
    }
    const items: MachineReadinessItem[] = [
      found.tmux === null
        ? item("tmux", "unknown")
        : found.tmux
          ? item("tmux", "ok")
          : item(
              "tmux",
              "missing",
              "CLI sessions run in tmux there, so they keep going when the terminal closes.",
              installFix("tmux", found.os),
            ),
      ...clis.map((h) => {
        const exe = AGENT_HARNESSES[h].cli;
        const there = found.clis[h];
        return there === undefined
          ? item(`cli:${h}`, "unknown")
          : there
            ? item(`cli:${h}`, "ok")
            : item(
                `cli:${h}`,
                "missing",
                `\`${exe}\` isn't on the PATH of a login shell there, which is where a session looks for it.`,
                installFix(h, found.os),
              );
      }),
    ];
    return { os: found.os, items, sudo: await sudoFound };
  };

  const withLive = (found: Readiness): Readiness => {
    let live: MachineReadinessItem[];
    try {
      live = options.liveItems?.() ?? [];
    } catch {
      live = [];
    }
    return live.length > 0 ? { ...found, items: [...found.items, ...live] } : found;
  };

  const readiness = (): Promise<Readiness> => {
    const clis = harnesses();
    const key = clis.join(",");
    let check = checks.found.get(key);
    if (!check || now() - check.at > (check.ready ? READY_CACHE_MS : CACHE_MS)) {
      const made = { at: now(), value: track("readiness checks", () => detect(clis)), ready: false };
      check = made;
      checks.found.set(key, made);
      made.value.then(
        ({ items }) => (made.ready = items.every((i) => i.state === "ok")),
        () => {
          if (checks.found.get(key) === made) checks.found.delete(key);
        },
      );
    }
    return check.value.then((found) => (last = found));
  };

  return {
    async within(maxWaitMs) {
      let timer: NodeJS.Timeout | undefined;
      const fallback = new Promise<Readiness | null>((resolve) => {
        timer = setTimeout(() => resolve(last), maxWaitMs);
      });
      const found = await Promise.race([readiness().catch(() => last), fallback]).finally(() => clearTimeout(timer));
      return found && withLive(found);
    },
    setConfiguredProviders(ids) {
      configured = ids;
    },
    forget() {
      checks.found.clear();
    },
    sudoNow: sudoCheck,
    shell,
  };
}

export interface LoginPathOptions {
  run?: ReadinessProbes["run"];
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

/**
 * The PATH a CLI session there would have (a project's checks find their programs on it): a login shell's, started the way
 * the readiness check starts one, with the folders installers use in front as the check script puts them. Read at
 * most once a minute. On Windows, and when the shell can't say, the server's own PATH.
 */
export function createLoginPath(options: LoginPathOptions = {}): () => Promise<string> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const now = options.now ?? Date.now;
  const run = options.run ?? loginShellRunner(userShell(env), env);
  const own = env.PATH ?? env.Path ?? "";
  let cached: { at: number; value: Promise<string> } | null = null;
  const read = async (): Promise<string> => {
    if (platform === "win32") return own;
    const result = await run(`PATH=${EXTRA_PATH}:$PATH; export PATH; echo path=$PATH`, CHECK_TIMEOUT_MS);
    const line = result.stdout.split("\n").findLast((l) => l.startsWith("path="));
    const path = line?.slice("path=".length).trim();
    if (path) return path;
    const home = env.HOME ?? "";
    return [EXTRA_PATH.replaceAll("$HOME", home), own].filter(Boolean).join(":");
  };
  return () => {
    if (!cached || now() - cached.at > CACHE_MS) cached = { at: now(), value: read() };
    return cached.value;
  };
}

/** What the line with the PATH starts with, among whatever the user's startup files print. */
const PATH_LINE = /^__PATH__(.*)\n/m;

export interface UserPathOptions extends LoginPathOptions {
  /** The user's shell; their account's unless set. */
  shell?: string;
  timeoutMs?: number;
}

/**
 * The PATH the user's own terminal has, for a server that is to find their agent CLIs: that of an interactive login shell,
 * as the install script asks for it (runnerInstall.ts), since on a Mac those CLIs are often put on it in `.zprofile` or
 * `.zshrc`. `createLoginPath`'s folders follow, and are all there is when that shell doesn't answer.
 */
export async function userPath(options: UserPathOptions = {}): Promise<string> {
  const env = options.env ?? process.env;
  const login = createLoginPath(options)();
  if ((options.platform ?? process.platform) === "win32") return login;
  // Beside each other, so that together they take no longer than one may.
  const interactive = runShell(
    options.shell ?? userShell(env),
    ["-lic", `printf '\\n__PATH__%s\\n' "$PATH"`],
    env,
    options.timeoutMs ?? CHECK_TIMEOUT_MS,
    PATH_LINE,
  );
  return joinPaths(PATH_LINE.exec((await interactive).stdout)?.[1] ?? "", await login);
}

const joinPaths = (...paths: string[]): string =>
  [...new Set(paths.flatMap((path) => path.trim().split(":")))].filter(Boolean).join(":");

/**
 * Gives a server the desktop app started on a Mac the user's PATH, before it looks for anything on it. An app opened from
 * Finder or at login has only macOS's own folders there, without the user's agent CLIs and gh; the background service has
 * the user's written into it when it is installed. What the app had itself comes last.
 */
export async function takeUserPath(env: NodeJS.ProcessEnv, options: UserPathOptions = {}): Promise<void> {
  if ((options.platform ?? process.platform) !== "darwin") return;
  env.PATH = joinPaths(await userPath({ ...options, env }), env.PATH ?? "");
}
