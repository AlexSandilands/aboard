import {
  BRAND,
  FIX_AGENT_BUDGET_USD,
  FIX_AGENT_MAX_TURNS,
  FIX_COMMAND_OPERATION,
  FIX_WITH_AGENT_OPERATION,
  fixPlan,
  fixTitle,
  fixVerifyCommand,
  PRIVILEGE_COMMANDS,
  T3_LINKS_FIX,
  T3_LINKS_REPAIR_OPERATION,
  type CommandFixId,
  type MachineFixResult,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { readClaudeResult, resolveExecutable } from "../../integrations/agents/claudeCli.ts";
import { remoteSh } from "../../integrations/remoteTerminal.ts";
import { repairT3AntigravityLinks } from "../../integrations/t3/t3AntigravityLinks.ts";
import { shQuote } from "../../integrations/terminal.ts";
import { EXTRA_PATH } from "./checkScript.ts";
import type { LoginDetector } from "./logins.ts";
import { defineOperation, type MachineOperation, type OperationContext } from "./operations.ts";
import { loginShellEnvironment, type ReadinessDetector } from "./readiness.ts";

// Fixing what this machine is missing, for its board (docs/features/fleet.md#fixing-from-the-board). The
// board names a fix by its id; what runs is looked up here, with this machine's own OS, and only a command that
// needs no sudo, password or browser is run. Fix with agent has Claude Code try what that can't do, without sudo,
// and is refused outright where sudo works without a password. Both have the runner check again when they end. The T3
// link repair is the runner's own code, not a command: it deletes only the stray files at T3 Code's fixed link paths.

export interface FixDeps {
  readiness: Pick<ReadinessDetector, "within" | "forget" | "sudoNow" | "shell">;
  logins: Pick<LoginDetector, "loginsWithin" | "forget">;
  platform?: NodeJS.Platform;
  /** Claude Code's executable; found on the runner's PATH, as its login check finds it, unless given. */
  claude?: () => string | null;
  /** util-linux's `setpriv`, which starts the agent with no_new_privs on Linux; found on the runner's PATH unless given. */
  setpriv?: () => string | null;
  /** What the login shell's environment is made from (HOME, USER, …): the runner's own unless given. */
  env?: NodeJS.ProcessEnv;
  /** Where T3 Code keeps its data here, and the user's home, for the T3 link repair. */
  t3Home: string;
  userHome: string;
}

/** How long a fix waits for the OS the readiness check found, which it needs to pick the command. */
const READINESS_WAIT_MS = 15_000;

/**
 * Nothing in a fix may stop to ask: git and apt don't prompt, sudo's helper fails at once. stdin is closed as well,
 * so a program that asks anyway reads nothing.
 */
export const NO_PROMPT_ENV: Record<string, string> = {
  GIT_TERMINAL_PROMPT: "0",
  DEBIAN_FRONTEND: "noninteractive",
  SUDO_ASKPASS: "/bin/false",
  HOMEBREW_NO_AUTO_UPDATE: "1",
  npm_config_yes: "true",
};

/** A line for the shell a session gets: the PATH folders installers use first, then `script`. */
const loginScript = (script: string) => `PATH=${EXTRA_PATH}:$PATH; export PATH; ${script}`;

/** Runs `script` in the user's login shell, the way the card's own check does, so it finds what a session would. */
/**
 * Runs `script` in the user's login shell started as the card's own check starts it (loginShellEnvironment: what sshd
 * gives a session, not the runner service's PATH), so a fix and its check find what that check finds. Otherwise a CLI
 * installed where only the service's PATH looks (an nvm prefix, say) would pass here and stay missing on the card.
 */
function inLoginShell(ctx: OperationContext<unknown>, deps: FixDeps, script: string) {
  const shell = deps.readiness.shell;
  return ctx.exec(shell, ["-c", remoteSh(loginScript(script))], {
    env: { ...loginShellEnvironment(deps.env ?? process.env), ...NO_PROMPT_ENV, SHELL: shell },
    cleanEnv: true,
  });
}

/** Whether the fix's check passes now; null when it couldn't be run. */
async function verify(ctx: OperationContext<unknown>, deps: FixDeps, fix: CommandFixId): Promise<boolean | null> {
  const result = await inLoginShell(ctx, deps, fixVerifyCommand(fix)).catch(() => null);
  if (!result || result.exitCode === null) return null;
  return result.exitCode === 0;
}

const OUTPUT_KEEP = 4_000;
const tail = (text: string) => (text.length > OUTPUT_KEEP ? `…${text.slice(-OUTPUT_KEEP)}` : text);

async function machineOs(deps: FixDeps) {
  const found = await deps.readiness.within(READINESS_WAIT_MS);
  return found?.os ?? null;
}

/** `fix-command`: a fix's allow-listed command, as this machine's own OS has it, then the check again. */
export function fixCommandOperation(deps: FixDeps): MachineOperation<typeof FIX_COMMAND_OPERATION.args> {
  return defineOperation({
    spec: FIX_COMMAND_OPERATION,
    async run(ctx) {
      const { fix } = ctx.args;
      if (fix === T3_LINKS_FIX) throw new AppError("VALIDATION", `${fixTitle(fix)} runs no command`);
      if ((deps.platform ?? process.platform) === "win32") {
        throw new AppError("CONFLICT", "Fix doesn't run commands on Windows; run it yourself");
      }
      const plan = fixPlan(fix, await machineOs(deps));
      if (plan.kind === "repair") throw new AppError("VALIDATION", `${fixTitle(fix)} runs no command`);
      if (plan.kind !== "run") {
        const why =
          plan.reason === "sudo"
            ? "it needs sudo"
            : plan.reason === "windows"
              ? "this machine runs Windows"
              : "this machine's package manager isn't known";
        throw new AppError(
          "CONFLICT",
          `${fixTitle(fix)} isn't one the board can run here: ${why}.${plan.command ? ` Run \`${plan.command}\` yourself.` : ""}`,
        );
      }
      ctx.update({ progress: `Running ${plan.command}` });
      const ran = await inLoginShell(ctx, deps, plan.argv.map(shQuote).join(" "));
      deps.readiness.forget();
      deps.logins.forget();
      const verified = await verify(ctx, deps, fix);
      return {
        ok: ran.exitCode === 0,
        exitCode: ran.exitCode,
        output: tail(ran.output.trim()),
        verified,
      } satisfies MachineFixResult;
    },
  });
}

/**
 * Claude Code's deny rules for a fix: the ways of writing a command that becomes root that the rules can see (bare, by
 * path, after another command, quoted for `sh -c`). They match the command as written, so they are a guard rail: what
 * stops the agent becoming root is no_new_privs on Linux, and on every system that it runs only where becoming root
 * asks for a password, with nothing that could give one.
 */
export function privilegeDenyRules(): string[] {
  return PRIVILEGE_COMMANDS.flatMap((cmd) => [
    `Bash(${cmd})`,
    `Bash(${cmd} *)`,
    `Bash(* ${cmd})`,
    `Bash(* ${cmd} *)`,
    `Bash(*/${cmd})`,
    `Bash(*/${cmd} *)`,
    `Bash(*"${cmd} *)`,
    `Bash(*'${cmd} *)`,
  ]);
}

/** The built-in tools the agent of a fix may use without asking: the shell and the files. No MCP server at all. */
export const FIX_AGENT_TOOLS = ["Bash", "Read", "Write", "Edit", "Glob", "Grep", "WebFetch"];

/** `claude -p` arguments for a fix's agent. The prompt goes over stdin. */
export function fixAgentArgs(): string[] {
  return [
    "-p",
    "--output-format",
    "json",
    // acceptEdits with an allow list: in -p nothing else is asked, so anything not allowed is refused.
    "--permission-mode",
    "acceptEdits",
    "--allowedTools",
    ...FIX_AGENT_TOOLS,
    "--disallowedTools",
    ...privilegeDenyRules(),
    // None of the user's MCP servers (the board's included) and only their own settings: it fixes one thing here.
    "--strict-mcp-config",
    "--setting-sources",
    "user",
    "--max-turns",
    String(FIX_AGENT_MAX_TURNS),
    "--max-budget-usd",
    String(FIX_AGENT_BUDGET_USD),
  ];
}

/** What the agent of a fix is told: the item, how it is usually fixed, what it may not do and how to check it. */
export function fixAgentPrompt(input: {
  fix: CommandFixId;
  machineName: string;
  command: string | null;
  needsSudo: boolean;
  failedOutput?: string | undefined;
}): string {
  const verifyCommand = fixVerifyCommand(input.fix);
  const usual = input.command
    ? `The usual fix is \`${input.command}\`${input.needsSudo ? ", which needs sudo, so it isn't an option here" : ""}.`
    : "This machine's package manager isn't known.";
  return [
    `You are fixing one missing prerequisite on ${input.machineName}, a machine the ${BRAND.name} board runs coding agents on. ` +
      `Nobody is watching: no one can answer a question or type a password.`,
    "",
    `The item: ${fixTitle(input.fix)}. ${usual}`,
    ...(input.failedOutput ? ["", "Running the usual fix failed with:", "```", input.failedOutput, "```"] : []),
    "",
    "Rules:",
    `- Never run ${PRIVILEGE_COMMANDS.join(", ")} or anything else that becomes root, and don't try to get a password. ` +
      "Install into the user's home folder instead (~/.local, ~/.npm-global, a user-level package manager).",
    "- Don't touch system files, other users' files, credentials or SSH keys.",
    "- Change as little as you can. If you put a folder on the PATH, do it in ~/.profile, so a login shell finds it.",
    `- ~/.local/bin, ~/bin and ~/.npm-global/bin are on the PATH the board checks.`,
    "- If it can't be done without root, stop and say so in one sentence: the user will run the usual fix themselves.",
    "",
    "Done means this exits 0 in a login shell started as an ssh session starts it, with only the bare environment " +
      `sshd gives (your own PATH here may have more): \`env -i HOME="$HOME" USER="$USER" PATH=/usr/local/bin:/usr/bin:/bin "$SHELL" -c "sh -lc '${verifyCommand}'"\`. ` +
      "Check it before you finish.",
    "End with one or two sentences on what you did.",
  ].join("\n");
}

/**
 * `fix-with-agent`: Claude Code, logged in here, tries a fix the board can't run (or one whose command failed)
 * without sudo, within a small budget; then the check runs again. Refused where sudo works without a password, or
 * where nobody can tell whether it does.
 */
export function fixWithAgentOperation(deps: FixDeps): MachineOperation<typeof FIX_WITH_AGENT_OPERATION.args> {
  return defineOperation({
    spec: FIX_WITH_AGENT_OPERATION,
    async run(ctx) {
      const { fix, machineName } = ctx.args;
      if (fix === T3_LINKS_FIX)
        throw new AppError("VALIDATION", `${fixTitle(fix)} is the runner's own; it needs no agent`);
      if ((deps.platform ?? process.platform) === "win32") {
        throw new AppError("CONFLICT", "Fix with agent doesn't run on Windows");
      }
      // Asked now, not from the card's last check: the hard control on what the agent could do.
      const sudo = await deps.readiness.sudoNow();
      if (sudo === "passwordless") {
        throw new AppError(
          "CONFLICT",
          `${machineName} can become root without a password, so an agent there could run anything as root. Fix it yourself.`,
        );
      }
      if (sudo === null) {
        throw new AppError("CONFLICT", `Couldn't tell whether becoming root asks for a password on ${machineName}`);
      }
      // On Linux the agent starts with no_new_privs, so no setuid helper (sudo, su, doas, pkexec) can raise it to root
      // whatever sudoers says. Without setpriv that can't be promised, so it doesn't start.
      const linux = (deps.platform ?? process.platform) === "linux";
      const setpriv = linux ? (deps.setpriv ?? (() => resolveExecutable("setpriv")))() : null;
      if (linux && !setpriv) {
        throw new AppError(
          "CONFLICT",
          `Fix with agent needs setpriv (util-linux) on ${machineName}, to keep the agent from becoming root`,
        );
      }
      const logins = await deps.logins.loginsWithin(READINESS_WAIT_MS);
      if (logins.find((l) => l.name === "claude")?.state !== "ok") {
        throw new AppError("CONFLICT", `Claude Code isn't logged in on ${machineName}`);
      }
      const claude = (deps.claude ?? (() => resolveExecutable("claude")))();
      if (!claude) throw new AppError("CONFLICT", `Claude Code isn't installed on ${machineName}`);
      const plan = fixPlan(fix, await machineOs(deps));
      ctx.update({ progress: "Claude Code is working on it" });
      const [exe, args] = setpriv
        ? [setpriv, ["--no-new-privs", "--", claude, ...fixAgentArgs()]]
        : [claude, fixAgentArgs()];
      const ran = await ctx.exec(exe, args, {
        stdin: fixAgentPrompt({
          fix,
          machineName,
          command: plan.command,
          needsSudo: plan.kind === "yours" && plan.reason === "sudo",
          failedOutput: ctx.args.failedOutput,
        }),
        env: NO_PROMPT_ENV,
      });
      deps.readiness.forget();
      deps.logins.forget();
      const verified = await verify(ctx, deps, fix);
      let said: string | null = null;
      let failed = ran.exitCode !== 0;
      try {
        const out = readClaudeResult(ran.stdout);
        said = out.result;
        failed ||= out.isError;
      } catch {
        failed = true;
      }
      return {
        ok: !failed && verified !== false,
        exitCode: ran.exitCode,
        output: tail((said ?? ran.output).trim()),
        verified,
      } satisfies MachineFixResult;
    },
  });
}

/**
 * `t3.antigravity-links.repair`: deletes the stray files blocking T3 Code's Antigravity skill links, each checked again
 * first (t3AntigravityLinks.ts), and says what is left. On any OS: the placeholders are a Windows (Cygwin) thing.
 */
export function t3LinksRepairOperation(
  deps: Pick<FixDeps, "t3Home" | "userHome">,
): MachineOperation<typeof T3_LINKS_REPAIR_OPERATION.args> {
  return defineOperation({
    spec: T3_LINKS_REPAIR_OPERATION,
    run() {
      const { repaired, left } = repairT3AntigravityLinks(deps.t3Home, deps.userHome);
      const where = (n: number) => (n === 1 ? "1 link" : `${n} links`);
      const said = [
        repaired.length > 0
          ? `Deleted the stray file at ${where(repaired.length)}; T3 Code links ${repaired.length === 1 ? "it" : "them"} on its next Antigravity launch.`
          : "No stray file was found at T3 Code's Antigravity skill links.",
        ...(left.length > 0 ? [`${where(left.length)} still broken.`] : []),
      ];
      return Promise.resolve({
        ok: left.length === 0,
        exitCode: null,
        output: said.join(" "),
        verified: left.length === 0,
      } satisfies MachineFixResult);
    },
  });
}

/** The fix operations. */
export const fixOperations = (deps: FixDeps): MachineOperation[] => [
  fixCommandOperation(deps),
  fixWithAgentOperation(deps),
  t3LinksRepairOperation(deps),
];
