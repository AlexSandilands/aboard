import { spawn } from "node:child_process";
import {
  AGENT_HARNESSES,
  AgentHarness,
  installFix,
  type MachineOs,
  type MachineReadinessItem,
  type ProviderId,
} from "@repo/contracts";
import { machineCheckScript, parseMachineCheck } from "./checkScript.ts";
import type { ProbeResult } from "./logins.ts";

// What a CLI session on this runner's machine would find (docs/features/remote-machines.md#ready-for): tmux and each
// CLI in use, on the PATH of a login shell started the way sshd starts one, and the OS for the fix commands. Checked at
// most once a minute, like the logins; the board adds whether it can log in over ssh, which only it can tell.

const CHECK_TIMEOUT_MS = 15_000;
const CACHE_MS = 60_000;

export interface Readiness {
  os: MachineOs | null;
  items: MachineReadinessItem[];
}

export interface ReadinessProbes {
  /** Runs the check script in a login `sh`; `code` is null when it was killed or couldn't start. */
  run(script: string, timeoutMs: number): Promise<ProbeResult>;
  platform: NodeJS.Platform;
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
  const env: Record<string, string> = { PATH: "/usr/local/bin:/usr/bin:/bin" };
  for (const key of ["HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TMPDIR"]) {
    const value = base[key];
    if (value) env[key] = value;
  }
  return env;
}

const runLoginSh: ReadinessProbes["run"] = (script, timeoutMs) =>
  new Promise((resolve) => {
    const child = spawn("sh", ["-lc", script], {
      stdio: ["ignore", "pipe", "pipe"],
      env: loginShellEnvironment(process.env),
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: error.message });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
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
  const probes: ReadinessProbes = {
    run: overrides.run ?? runLoginSh,
    platform: overrides.platform ?? process.platform,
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
      found.tmux
        ? item("tmux", "ok")
        : item(
            "tmux",
            "missing",
            "CLI sessions run in tmux there, so they keep going when the terminal closes.",
            installFix("tmux", found.os),
          ),
      ...clis.map((h) => {
        const exe = AGENT_HARNESSES[h].cli;
        return found.clis[h]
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
