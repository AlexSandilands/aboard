import { spawn } from "node:child_process";
import { userInfo } from "node:os";
import {
  AGENT_HARNESSES,
  AgentHarness,
  installFix,
  type MachineOs,
  type MachineReadinessItem,
  type ProviderId,
} from "@repo/contracts";
import { remoteSh } from "../remoteTerminal.ts";
import { EXTRA_PATH, machineCheckScript, parseMachineCheck } from "./checkScript.ts";
import type { ProbeResult } from "./logins.ts";

// What a CLI session on this runner's machine would find (docs/features/remote-machines.md#ready-for): tmux and each
// CLI in use, on the PATH of the user's shell started the way sshd starts it, and the OS for the fix commands. Checked at
// most once a minute, like the logins; the board adds whether it can log in over ssh, which only it can tell.

const CHECK_TIMEOUT_MS = 15_000;
const CACHE_MS = 60_000;

export interface Readiness {
  os: MachineOs | null;
  items: MachineReadinessItem[];
}

export interface ReadinessProbes {
  /**
   * Runs the check script as an ssh session would: through the user's own shell, which runs `sh -lc` with it. `code` is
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
  /** Checked now or within the last minute, waiting at most `maxWaitMs`; past that the last answer (or null). */
  within(maxWaitMs: number): Promise<Readiness | null>;
  /**
   * The providers the board says something would run here; undefined (a board from before) checks every one added
   * and on in this machine's settings.
   */
  setConfiguredProviders(ids: readonly ProviderId[] | undefined): void;
}

export interface ReadinessOptions {
  /** The providers added and on in this machine's settings (the board's, as last sent). */
  enabledProviders: () => readonly ProviderId[];
  now?: () => number;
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
    new Promise((resolve) => {
      // Its own process group, so a timeout ends the `sh -lc` (and anything a startup file started) with the shell.
      const child = spawn(shell, ["-c", remoteSh(script)], {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...loginShellEnvironment(base), SHELL: shell },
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
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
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
  const env = overrides.env ?? process.env;
  const shell = overrides.shell ?? userShell(env);
  const probes: ReadinessProbes = {
    run: overrides.run ?? loginShellRunner(shell, env),
    platform: overrides.platform ?? process.platform,
    shell,
    env,
  };
  let configured: readonly ProviderId[] | undefined;
  let cached: { at: number; key: string; value: Promise<Readiness> } | null = null;
  let last: Readiness | null = null;

  const harnesses = (): AgentHarness[] => {
    const ids = new Set(configured ?? options.enabledProviders());
    return AgentHarness.options.filter((h) => ids.has(h));
  };

  const detect = async (clis: readonly AgentHarness[]): Promise<Readiness> => {
    if (probes.platform === "win32") {
      // Sessions there would run over ssh in tmux, which Windows doesn't have.
      return {
        os: { id: "windows", name: "Windows", packageManager: null },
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
    const result = await probes.run(script, CHECK_TIMEOUT_MS);
    const found = parseMachineCheck(result.stdout);
    if (!found.checked) {
      const why = result.code === null ? "didn't finish" : "failed";
      const detail = `A login shell's check ${why}${result.stderr.trim() ? `: ${result.stderr.trim().split("\n").at(-1)}` : ""}.`;
      return {
        os: found.os,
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
    return { os: found.os, items };
  };

  const readiness = (): Promise<Readiness> => {
    const clis = harnesses();
    const key = clis.join(",");
    if (!cached || cached.key !== key || now() - cached.at > CACHE_MS) {
      const value = detect(clis).then((r) => (last = r));
      cached = { at: now(), key, value };
      value.catch(() => {
        if (cached?.value === value) cached = null;
      });
    }
    return cached.value;
  };

  return {
    async within(maxWaitMs) {
      let timer: NodeJS.Timeout | undefined;
      const fallback = new Promise<Readiness | null>((resolve) => {
        timer = setTimeout(() => resolve(last), maxWaitMs);
      });
      return Promise.race([readiness().catch(() => last), fallback]).finally(() => clearTimeout(timer));
    },
    setConfiguredProviders(ids) {
      configured = ids;
    },
  };
}

export interface LoginPathOptions {
  run?: ReadinessProbes["run"];
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

/**
 * The PATH a CLI session there would have (#228's checks find their programs on it): a login shell's, started the way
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
