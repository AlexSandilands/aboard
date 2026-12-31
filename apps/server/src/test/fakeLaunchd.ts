import { LAUNCHD_LABEL } from "@repo/contracts";

/** launchd starts the same agent at most once in this time. */
const THROTTLE_MS = 10_000;
/** What it gives an agent to end, unless its plist says otherwise. */
const EXIT_SECONDS = 5;

/**
 * A stand-in for launchd and `launchctl`, holding our one agent to launchd's rules: what its plist says about starting
 * again, that a disabled agent isn't loaded, and that one goes on being loaded while it stops. By `Date.now()`, which a
 * test moves. Never the real one: the agent's label is fixed, so that would replace the runner this computer has.
 */
export function fakeLaunchd(options: {
  /** The plist at a path, or null. */
  readFile: (path: string) => string | null;
  /** Where the agent's plist is, which a login loads. */
  plist: string;
  /** How long the agent takes to end once it is asked to. */
  closeMs?: number;
  /** Nobody is logged in at the Mac. */
  noSession?: boolean;
  /** `launchctl <verb>` that fails. */
  fails?: string;
}) {
  const target = `gui/501/${LAUNCHD_LABEL}`;
  let agent: { plist: string; startedAt: number | null; startsAt: number | null; stopsAt: number | null } | null = null;
  let disabled = false;
  let starts = 0;
  let killed = false;

  const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
  const no = (status: number, stderr: string) => ({ status, stdout: "", stderr });

  /** What the time that has passed did. */
  function settle(): void {
    if (agent?.stopsAt != null && Date.now() >= agent.stopsAt) agent = null;
    if (agent?.startsAt != null && Date.now() >= agent.startsAt) begin();
  }
  function begin(): void {
    agent!.startedAt = Date.now();
    agent!.startsAt = null;
    starts += 1;
  }
  const flag = (key: string) => new RegExp(`<key>${key}</key>\\s*<(true|false)/>`).exec(agent!.plist)?.[1];

  function load(path: string) {
    const plist = options.readFile(path);
    if (plist === null || agent || disabled) return no(5, "Bootstrap failed: 5: Input/output error");
    agent = { plist, startedAt: null, startsAt: null, stopsAt: null };
    if (flag("RunAtLoad") === "true") begin();
    return ok();
  }

  function unload() {
    if (!agent) return no(3, "Boot-out failed: 3: No such process");
    const limit = Number(/<key>ExitTimeOut<\/key>\s*<integer>(\d+)</.exec(agent.plist)?.[1] ?? EXIT_SECONDS) * 1000;
    const close = agent.startedAt === null ? 0 : (options.closeMs ?? 0);
    killed = close > limit;
    agent.startsAt = null;
    agent.stopsAt = Date.now() + Math.min(close, limit);
    settle();
    return ok();
  }

  function launchctl(args: string[]) {
    settle();
    const [verb, at, path] = args;
    if (options.fails === verb) return no(1, "no answer");
    if (verb === "print" && at === "gui/501") return options.noSession ? no(113, "Could not find domain") : ok();
    if (verb === "bootstrap") return load(path!);
    if (verb === "print-disabled") {
      return ok(`disabled services = {\n\t\t"${LAUNCHD_LABEL}" => ${disabled ? "disabled" : "enabled"}\n\t}`);
    }
    if (at !== target) return no(64, `Unrecognized target specifier: ${at}`);
    if (verb === "enable" || verb === "disable") {
      disabled = verb === "disable";
      return ok();
    }
    if (verb === "bootout") return unload();
    if (!agent) return no(113, "Could not find service");
    if (verb === "kickstart") {
      if (agent.startedAt === null) begin();
      return ok();
    }
    const running = agent.startedAt !== null;
    return ok(`\tstate = ${running ? "running" : "not running"}\n${running ? "\tpid = 100\n" : ""}`);
  }

  return {
    launchctl,
    /** The agent runs: not waiting to be started again, nor on its way out. */
    running: () => {
      settle();
      return agent?.startedAt != null && agent.stopsAt === null;
    },
    loaded: () => {
      settle();
      return agent !== null;
    },
    disabled: () => disabled,
    starts: () => starts,
    /** It took longer to end than launchd allows. */
    killed: () => killed,
    /** The agent ends by itself. */
    exits(code: number): void {
      const { startedAt } = agent!;
      agent!.startedAt = null;
      // KeepAlive with SuccessfulExit false: again after a failure, not after a clean exit.
      const again = /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/.test(agent!.plist);
      if (again && code !== 0) agent!.startsAt = Math.max(Date.now(), startedAt! + THROTTLE_MS);
    },
    /** The user logs out, and in again: every agent in the folder is loaded that isn't disabled. */
    loginAgain(): void {
      agent = null;
      if (options.readFile(options.plist) !== null && !disabled) load(options.plist);
    },
  };
}
