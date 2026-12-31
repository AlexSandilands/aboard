import { spawn } from "node:child_process";
import { join } from "node:path";
import {
  BRAND,
  MACHINE_PUSH_CHECKING,
  type MachineLogin,
  type MachineLoginName,
  type MachinePush,
  remoteRepo,
} from "@repo/contracts";
import { childEnvironment } from "../../integrations/childEnv.ts";
import { resolveExecutable } from "../../integrations/agents/claudeCli.ts";
import { track } from "../../integrations/loopMonitor.ts";
import { logInfo, type Logger } from "../../integrations/util.ts";
import { folderLooks, type FolderLooks } from "./folderLooks.ts";

// What a runner can log in to (docs/features/fleet.md#status-and-logins): the agent CLIs it runs and what
// it pushes with. Each is a login the machine's user makes themselves; the board only reports what is missing.

export interface ProbeResult {
  /** Null when the program ended by a signal or the timeout. */
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface LoginProbes {
  /** The program's path on the runner's PATH, or null. */
  find(command: string): string | null;
  /** Runs with stdin closed, in `env` when given (the runner's own otherwise). */
  run(exe: string, args: string[], timeoutMs: number, env?: Record<string, string>): Promise<ProbeResult>;
  env: NodeJS.ProcessEnv;
}

const PROBE_TIMEOUT_MS = 15_000;
/** How long an answer is reused: the checks start several programs, and the board asks every half minute. */
const CACHE_MS = 60_000;
/**
 * How long a login that works is believed. Asking starts each CLI, on an idle machine too, and a login rarely goes away;
 * one that is missing is asked about every CACHE_MS, so the user's fix shows within a minute.
 */
export const LOGIN_OK_CACHE_MS = 5 * 60_000;

const runProbe: LoginProbes["run"] = (exe, args, timeoutMs, env) =>
  new Promise((resolve) => {
    const child = spawn(exe, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, ...(env ? { env } : {}) });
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

const login = (name: MachineLoginName, state: MachineLogin["state"], detail: string | null = null): MachineLogin => ({
  name,
  state,
  detail,
});

/**
 * A CLI whose own command says whether it is logged in, by its exit code: 0 is logged in. A program that can't be
 * run or times out is `unknown`, since that says nothing about the login.
 */
async function cliLogin(
  probes: LoginProbes,
  name: MachineLoginName,
  args: string[],
  fix: string,
): Promise<MachineLogin> {
  const exe = probes.find(name);
  if (!exe) return login(name, "missing", `\`${name}\` isn't on the runner's PATH.`);
  const result = await probes.run(exe, args, PROBE_TIMEOUT_MS);
  if (result.code === 0) return login(name, "ok");
  if (result.code === null) return login(name, "unknown", `\`${name} ${args.join(" ")}\` didn't finish.`);
  return login(name, "logged-out", fix);
}

/**
 * Whether git can push to GitHub: through gh's credential helper, any other helper, or an SSH key GitHub accepts.
 * GitHub only: it is where the board's pull requests are.
 */
async function gitLogin(probes: LoginProbes, gh: MachineLogin): Promise<MachineLogin> {
  const git = probes.find("git");
  if (!git) return login("git", "missing", "`git` isn't on the runner's PATH.");
  const helpers = await probes.run(git, ["config", "--get-regexp", "^credential\\..*helper$"], PROBE_TIMEOUT_MS);
  const helper = helpers.code === 0 ? helpers.stdout.trim() : "";
  // gh's helper answers only while gh is logged in; any other helper is the user's, and taken at its word.
  const viaGh = /gh(\.exe)?["']? auth git-credential/.test(helper);
  if (helper && (!viaGh || gh.state === "ok")) return login("git", "ok");
  const ssh = probes.find("ssh");
  if (ssh) {
    // GitHub greets a key it knows and closes with exit 1; anything else is a key it doesn't.
    const hello = await probes.run(
      ssh,
      ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "git@github.com"],
      PROBE_TIMEOUT_MS,
    );
    if (/successfully authenticated/i.test(hello.stderr + hello.stdout)) return login("git", "ok");
  }
  return login(
    "git",
    "logged-out",
    "git has no way to push to GitHub. Run `gh auth setup-git` on the machine, or add an SSH key to GitHub.",
  );
}

// --- Pushing from each project's checkout ---

/** A dry-run push reaches the host and back; a slow link or a host that hangs gives up here. */
export const PUSH_PROBE_TIMEOUT_MS = 20_000;
/** A push that got through is checked again after this long: credentials rarely go away. */
export const PUSH_OK_CACHE_MS = 10 * 60_000;
/** One that failed is checked again sooner, so a fix the user made shows within a minute. */
export const PUSH_FAILED_CACHE_MS = 60_000;

/** A project the runner has, and the folder of its checkout (null for one with no repository). */
export interface PushTarget {
  /** The board's id for it. */
  projectId: string;
  title: string;
  dir: string | null;
}

/** The transport and host a push URL uses. `remoteRepo` drops the scheme, so it is read here. */
export function pushTransport(url: string): Pick<MachinePush, "transport" | "host"> {
  const host = remoteRepo(url.trim())?.host ?? null;
  if (/^https?:\/\//i.test(url)) return { transport: "https", host };
  if (/^ssh:\/\//i.test(url) || /^[^@/\s]+@[^:/\s]+:/.test(url)) return { transport: "ssh", host };
  return { transport: "other", host };
}

/**
 * The environment a probe push runs in: the agents' own (childEnvironment), with every way git or ssh could ask for
 * a password turned off. A runner nobody sits at must never wait on a prompt or open an askpass window, and must
 * fail the way an agent's push would.
 */
export function pushProbeEnvironment(
  base: NodeJS.ProcessEnv,
  configuredSsh: string | null = null,
): Record<string, string> {
  const env = childEnvironment({}, base);
  // ssh's options go after the user's own command (GIT_SSH_COMMAND, else core.sshCommand), which may name a key or a
  // wrapper. A GIT_SSH program (plink, say) takes other options, so it is left alone.
  const sshCommand = env.GIT_SSH_COMMAND?.trim() || configuredSsh?.trim() || (env.GIT_SSH ? null : "ssh");
  return {
    ...env,
    GIT_TERMINAL_PROMPT: "0",
    // An askpass that answers nothing, so git's own fallbacks (core.askpass, SSH_ASKPASS) never open a window. Where
    // `true` can't be run, git says so and, with prompts off, fails just the same.
    GIT_ASKPASS: "true",
    SSH_ASKPASS_REQUIRE: "never",
    GCM_INTERACTIVE: "never",
    // As for a clone, no transport that runs a command (`ext::`); a local path is the checkout's own and runs none.
    GIT_ALLOW_PROTOCOL: "https:http:ssh:git:file",
    ...(sshCommand ? { GIT_SSH_COMMAND: `${sshCommand} -o BatchMode=yes -o ConnectTimeout=10` } : {}),
  };
}

/** The last line git wrote that says something, for the card. */
const lastLine = (text: string): string =>
  text
    .split("\n")
    .map((line) => line.replace(/^(fatal|error|remote):\s*/i, "").trim())
    .findLast(Boolean) ?? "";

/** Why a probe push failed, in a sentence with its fix, and a command that fixes it when there is one. */
export function pushFailure(
  where: Pick<MachinePush, "transport" | "host">,
  stderr: string,
  context: { machine: string; gh: MachineLogin | undefined },
): Pick<MachinePush, "detail" | "command"> {
  const host = where.host ?? "the remote";
  const said = lastLine(stderr);
  const gitSaid = said ? ` git said: ${said.replace(/[.\s]+$/, "")}.` : "";
  if (where.transport === "https") {
    const noCredentials =
      /could not read (username|password)|terminal prompts disabled|authentication failed|invalid username or password|askpass/i.test(
        stderr,
      );
    if (!noCredentials) return { detail: `HTTPS push to ${host} failed.${gitSaid}`, command: null };
    if (host === "github.com" && context.gh?.state === "ok") {
      return {
        detail: `HTTPS push to github.com has no credentials. Run \`gh auth setup-git\` on ${context.machine} (gh is logged in), or use an SSH remote.`,
        command: "gh auth setup-git",
      };
    }
    if (host === "github.com" && context.gh?.state === "missing") {
      return {
        detail: `HTTPS push to github.com has no credentials. Install gh on ${context.machine} and run \`gh auth login\`, then \`gh auth setup-git\`; or set up another credential helper, or use an SSH remote.`,
        command: null,
      };
    }
    if (host === "github.com") {
      return {
        detail: `HTTPS push to github.com has no credentials. Run \`gh auth login\` on ${context.machine}, then \`gh auth setup-git\`, or use an SSH remote.`,
        command: "gh auth login",
      };
    }
    return {
      detail: `HTTPS push to ${host} has no credentials. Set up a git credential helper for ${host} on ${context.machine}, or use an SSH remote.`,
      command: null,
    };
  }
  if (where.transport === "ssh") {
    if (/host key verification failed/i.test(stderr)) {
      return {
        detail: `${context.machine} doesn't know ${host}'s host key. Run \`ssh ${host}\` there once and accept it.`,
        command: null,
      };
    }
    if (/permission denied|publickey/i.test(stderr)) {
      return {
        detail: `SSH push to ${host} was refused. Add an SSH key ${host} accepts on ${context.machine}.${gitSaid}`,
        command: null,
      };
    }
    return { detail: `SSH push to ${host} failed.${gitSaid}`, command: null };
  }
  return { detail: `Push to ${host} failed.${gitSaid}`, command: null };
}

const dotGitOf = (dir: string): string => join(dir, ".git");

/**
 * Whether git can push from `target`'s checkout to the URL it pushes to: a dry-run push of HEAD to a branch nobody
 * has, which asks the host for write access without sending anything. `--no-verify` keeps the project's pre-push hook
 * out of it. `ls-remote` wouldn't do: reading a public repository needs no credentials. "silent" when its folder didn't
 * answer, which says nothing about pushing.
 */
async function pushCheck(
  probes: LoginProbes,
  target: PushTarget,
  context: { machine: string; gh: () => Promise<MachineLogin | undefined>; looks: FolderLooks },
): Promise<MachinePush | "silent"> {
  const base = { projectId: target.projectId, title: target.title };
  const none = { transport: null, host: null, command: null } as const;
  const notSetUp = {
    ...base,
    ...none,
    state: "not-cloned",
    detail: "Checked once its folder is set up here.",
  } as const;
  if (!target.dir) return notSetUp;
  const dotGit = dotGitOf(target.dir);
  const seen = (await context.looks.look([dotGit])).get(dotGit);
  if (!seen) return "silent";
  if (seen.state === "missing") return notSetUp;
  const git = probes.find("git");
  if (!git) return { ...base, ...none, state: "unknown", detail: "`git` isn't on the runner's PATH." };
  const plain = childEnvironment({}, probes.env);
  const ssh = await probes.run(git, ["-C", target.dir, "config", "--get", "core.sshCommand"], PROBE_TIMEOUT_MS, plain);
  const env = pushProbeEnvironment(probes.env, ssh.code === 0 ? ssh.stdout : null);
  const url = await probes.run(git, ["-C", target.dir, "remote", "get-url", "--push", "origin"], PROBE_TIMEOUT_MS, env);
  if (url.code !== 0 || !url.stdout.trim()) {
    return { ...base, ...none, state: "unknown", detail: "The checkout has no `origin` to push to." };
  }
  const where = pushTransport(url.stdout.trim());
  // A clone of an empty repository has no commit to push, which says nothing about credentials.
  const head = await probes.run(git, ["-C", target.dir, "rev-parse", "--verify", "-q", "HEAD"], PROBE_TIMEOUT_MS, env);
  if (head.code !== 0) {
    return { ...base, ...where, state: "unknown", detail: "Checked once the checkout has a commit.", command: null };
  }
  const result = await probes.run(
    git,
    ["-C", target.dir, "push", "--dry-run", "--no-verify", "origin", `HEAD:refs/heads/${BRAND.id}-push-probe`],
    PUSH_PROBE_TIMEOUT_MS,
    env,
  );
  if (result.code === 0) return { ...base, ...where, state: "ok", detail: null, command: null };
  if (result.code === null) {
    return {
      ...base,
      ...where,
      state: "unknown",
      detail: `A dry-run push to ${where.host ?? "origin"} didn't finish within ${PUSH_PROBE_TIMEOUT_MS / 1000}s.`,
      command: null,
    };
  }
  const failure = pushFailure(where, result.stderr, { machine: context.machine, gh: await context.gh() });
  return { ...base, ...where, state: "failing", ...failure };
}

export interface LoginDetector {
  /** The runner's logins, checked now or within the last minute (LOGIN_OK_CACHE_MS for one that works). */
  logins(): Promise<MachineLogin[]>;
  /**
   * The same, waiting at most `maxWaitMs`: past that, the last answer there was (or every login as unknown), while
   * the check carries on for the next call. The checks can take longer than a board waits for an answer.
   */
  loginsWithin(maxWaitMs: number): Promise<MachineLogin[]>;
  /**
   * Whether each project can push, as last checked; never waits. A project not checked yet, or due again, is
   * checked in the background and reads `unknown` until its first answer. Null when there are no projects: the git
   * login then stands for the machine.
   */
  pushes(): MachinePush[] | null;
  /** Drops the logins and push checks found, so the next read checks again: after a fix ran. */
  forget(): void;
}

export interface LoginDetectorOptions {
  now?: () => number;
  /** The projects the runner has; none by default. */
  pushTargets?: () => PushTarget[];
  /** How the projects' folders are looked up; the runner's own way unless a test sets it. */
  looks?: FolderLooks | undefined;
  /** How the fix text names the machine. */
  machineName?: () => string;
  /** Where a change in a login's or a push check's state is said. */
  log?: Logger;
  /** The machine's one detector, for the other stores of a runner: the logins are its, the push checks each store's. */
  machine?: Pick<LoginDetector, "logins" | "loginsWithin" | "forget"> | undefined;
}

const LOGIN_NAMES: MachineLoginName[] = ["claude", "codex", "gh", "git"];

export function createLoginDetector(
  overrides: Partial<LoginProbes> = {},
  options: LoginDetectorOptions = {},
): LoginDetector {
  const now = options.now ?? Date.now;
  const log = options.log ?? console;
  const looks = options.looks ?? folderLooks;
  const env = overrides.env ?? process.env;
  const probes: LoginProbes = {
    env,
    find: overrides.find ?? ((command) => resolveExecutable(command, env)),
    run: overrides.run ?? runProbe,
  };
  let cached: { at: number; value: Promise<MachineLogin[]> } | null = null;
  let last: MachineLogin[] | null = null;

  /** The logins that worked, and when they were asked about. */
  const working = new Map<MachineLoginName, { at: number; login: MachineLogin }>();
  const unlessWorking = async (name: MachineLoginName, check: () => Promise<MachineLogin>): Promise<MachineLogin> => {
    const known = working.get(name);
    if (known && now() - known.at <= LOGIN_OK_CACHE_MS) return known.login;
    const at = now();
    const found = await check();
    if (found.state === "ok") working.set(name, { at, login: found });
    else working.delete(name);
    return found;
  };

  const detect = (): Promise<MachineLogin[]> => track("login checks", detectNow);
  const detectNow = async (): Promise<MachineLogin[]> => {
    const [claude, codex, gh] = await Promise.all([
      unlessWorking("claude", () =>
        cliLogin(probes, "claude", ["auth", "status"], "Run `claude` on the machine and log in."),
      ),
      unlessWorking("codex", () => cliLogin(probes, "codex", ["login", "status"], "Run `codex login` on the machine.")),
      unlessWorking("gh", () => cliLogin(probes, "gh", ["auth", "status"], "Run `gh auth login` on the machine.")),
    ]);
    // It may push with gh's login.
    if (gh.state !== "ok") working.delete("git");
    const next = [claude, codex, gh, await unlessWorking("git", () => gitLogin(probes, gh))];
    // Said only when one changed since the last check: they are checked every few minutes while the board looks.
    const before = new Map((last ?? []).map((l) => [l.name, l.state]));
    const changes = next
      .filter((l) => before.get(l.name) !== l.state)
      .map((l) => `${l.name} ${before.get(l.name) ?? "unchecked"} → ${l.state}`);
    if (changes.length > 0) logInfo(log, "logins", changes.join(", "));
    last = next;
    return last;
  };

  const logins = (): Promise<MachineLogin[]> => {
    if (options.machine) return options.machine.logins();
    if (!cached || now() - cached.at > CACHE_MS) {
      const value = detect();
      cached = { at: now(), value };
      // A check that threw isn't kept: the next call tries again.
      value.catch(() => {
        if (cached?.value === value) cached = null;
      });
    }
    return cached.value;
  };

  /** Each project's last answer, and when it was checked; by folder, so a re-cloned project is checked afresh. */
  const pushResults = new Map<string, { at: number; push: MachinePush }>();
  const pushRunning = new Map<string, Promise<void>>();
  const pushKey = (target: PushTarget) => `${target.projectId}\0${target.dir ?? ""}`;

  const stillChecking = (target: PushTarget): MachinePush => ({
    projectId: target.projectId,
    title: target.title,
    transport: null,
    host: null,
    state: "unknown",
    detail: MACHINE_PUSH_CHECKING,
    command: null,
  });

  /** What is said while the project's folder can't be looked in: as before, unless it is the folder that is silent. */
  const unanswered = (target: PushTarget, known: MachinePush | undefined): MachinePush => {
    const { dir } = target;
    // A status looks at the folder itself first, and nothing in it is tried while that look is still out.
    if (dir && (looks.silent(dir) || looks.silent(dotGitOf(dir)))) {
      const detail = "Its folder didn't answer; check the drive it is on.";
      return { ...stillChecking(target), detail };
    }
    return known ?? stillChecking(target);
  };

  const refreshPush = (target: PushTarget, key: string) => {
    const job = (async () => {
      // gh's login decides a failure's fix text: the cached one, or checked now.
      const gh = async () => (await logins().catch((): MachineLogin[] => last ?? [])).find((l) => l.name === "gh");
      const machine = options.machineName?.() || "the machine";
      const checked = await pushCheck(probes, target, { machine, gh, looks });
      const known = pushResults.get(key)?.push;
      const push = checked === "silent" ? unanswered(target, known) : checked;
      const before = known?.state;
      if (before !== push.state) {
        logInfo(log, "logins", `pushing ${target.title}: ${before ?? "unchecked"} → ${push.state}`);
      }
      pushResults.set(key, { at: now(), push });
    })()
      .catch(() => {
        pushResults.set(key, {
          at: now(),
          push: { ...stillChecking(target), detail: "The push check failed to run." },
        });
      })
      .finally(() => pushRunning.delete(key));
    pushRunning.set(key, job);
  };

  return {
    logins,
    pushes() {
      const targets = options.pushTargets?.() ?? [];
      if (targets.length === 0) return null;
      return targets.map((target) => {
        const key = pushKey(target);
        const hit = pushResults.get(key);
        const ttl = hit?.push.state === "ok" ? PUSH_OK_CACHE_MS : PUSH_FAILED_CACHE_MS;
        if ((!hit || now() - hit.at > ttl) && !pushRunning.has(key)) refreshPush(target, key);
        // What was last known stays shown while it is checked again.
        return hit ? { ...hit.push, title: target.title } : stillChecking(target);
      });
    },
    forget() {
      options.machine?.forget();
      cached = null;
      working.clear();
      // A check still running finishes into its slot; the next read starts a new one for any other.
      pushResults.clear();
    },
    loginsWithin(maxWaitMs) {
      if (options.machine) return options.machine.loginsWithin(maxWaitMs);
      let timer: NodeJS.Timeout | undefined;
      const fallback = new Promise<MachineLogin[]>((resolve) => {
        timer = setTimeout(
          () => resolve(last ?? LOGIN_NAMES.map((name) => login(name, "unknown", "Still being checked."))),
          maxWaitMs,
        );
      });
      return Promise.race([logins(), fallback]).finally(() => clearTimeout(timer));
    },
  };
}
