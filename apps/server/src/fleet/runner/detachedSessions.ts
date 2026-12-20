import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_HARNESSES, LAUNCHABLE_HARNESSES, type AgentCliStatus, type AgentHarness } from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { BOARD_TOKEN_ENV } from "../../integrations/agents/headlessAgent.ts";
import { cliHarness, ownMcpArgs, ownMcpConfig } from "../../integrations/remoteTerminal.ts";
import { shQuote } from "../../integrations/terminal.ts";
import { messageOf, type Logger } from "../../integrations/util.ts";
import { EXTRA_PATH } from "./checkScript.ts";

// A CLI session a machine starts by itself, for a board with no terminal to open it in: a cloud board
// (docs/features/agent-sessions.md#started-by-a-cloud-board). It runs in a detached tmux session, which the user
// attaches to on the machine. Started from the runner's systemd service, tmux would land in the service's control
// group and die with every restart or update of it, so on Linux it starts in a scope of its own.

/** What a process this module starts answered. */
export interface ProcessAnswer {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a program with no shell in between; a program that can't start answers a code of its own, never throws. */
export type RunProcess = (file: string, args: readonly string[], opts?: { cwd?: string }) => Promise<ProcessAnswer>;

export const runProcess: RunProcess = (file, args, opts = {}) =>
  new Promise((resolve) => {
    execFile(
      file,
      [...args],
      { cwd: opts.cwd, timeout: 20_000, windowsHide: true, encoding: "utf8" },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : 127) : 0;
        resolve({ code, stdout, stderr: stderr || (error && code === 127 ? messageOf(error) : "") });
      },
    );
  });

/** The tmux session option set once the CLI in it has exited (as `remoteSessionScript` sets it). */
const ENDED_OPTION = "@ended";

export interface DetachedHost {
  platform: NodeJS.Platform;
  run: RunProcess;
  /** Where the scripts that start sessions are written; each removes itself once read, as it holds the prompt. */
  scriptsDir: string;
  /** The machine's name, for what is said when it can't. */
  machine: () => string;
  log: Logger;
}

/** What a login shell on the machine finds of tmux and the CLIs: their paths, by command name. */
export async function findCommands(host: DetachedHost): Promise<Map<string, string>> {
  const names = ["tmux", ...LAUNCHABLE_HARNESSES.map((h) => AGENT_HARNESSES[h].cli)];
  // A login shell, as the session's own script is run by: the PATH the user's profile sets is where the CLIs are.
  const script =
    `PATH=${EXTRA_PATH}:$PATH; export PATH; ` +
    `for c in ${names.join(" ")}; do p=$(command -v "$c" 2>/dev/null) && printf '%s\\t%s\\n' "$c" "$p"; done; true`;
  const answer = await host.run("sh", ["-lc", script]);
  const found = new Map<string, string>();
  for (const line of answer.stdout.split("\n")) {
    const [name, path] = line.split("\t");
    if (name && path?.startsWith("/")) found.set(name, path.trim());
  }
  return found;
}

/** Why a session can't start on this machine with `harness`, or null when it can. */
export function cantStart(host: DetachedHost, found: Map<string, string>, harness: AgentHarness): string | null {
  const name = host.machine();
  if (host.platform === "win32") {
    return `A session started from the cloud runs in tmux, which ${name} (Windows) hasn't got: start a T3 Code thread there instead.`;
  }
  if (!found.has("tmux"))
    return `tmux isn't installed on ${name}: install it, or start a T3 Code thread there instead.`;
  const cli = AGENT_HARNESSES[harness].cli;
  if (!found.has(cli)) return `${AGENT_HARNESSES[harness].label} (${cli}) isn't installed on ${name}.`;
  return null;
}

/** Each CLI as the launch dialog offers it for this machine. */
export function cliStatuses(host: DetachedHost, found: Map<string, string>): AgentCliStatus[] {
  return LAUNCHABLE_HARNESSES.map((harness) => {
    const reason = cantStart(host, found, harness);
    return reason
      ? { harness, available: false, path: null, reason }
      : { harness, available: true, path: found.get(AGENT_HARNESSES[harness].cli) ?? null };
  });
}

/**
 * The script tmux runs for the session: in a login shell, the CLI in the session's folder, then a shell that keeps
 * what it last printed readable, with the session marked as ended. It deletes itself first: it holds the prompt,
 * which the CLI has on its command line from then on.
 *
 * The runner's token, when its server has one, never goes on the CLI's command line, which any local process can read
 * (as for headless runs, docs/features/sail.md#headless-drivers): Codex reads it from BOARD_TOKEN_ENV, set here, and
 * Claude Code from a config file only this user can read, beside the script, removed when the CLI exits or the
 * tmux session is killed. The values pass through `printf`, a shell builtin, so they aren't on a command line on the
 * way either.
 */
export function detachedSessionScript(input: {
  cwd: string;
  argv: readonly string[];
  mcpUrl: string;
  /** The runner's access token, when its server has one (the desktop app's does). */
  mcpToken?: string | null;
  /** The user's other entries for a board in the CLI's config here, switched off (otherBoardsIn). */
  hidden?: readonly string[];
}): string {
  const [cli, ...args] = input.argv.map(shQuote);
  const token = input.mcpToken || null;
  const harness = cliHarness(input.argv[0]!);
  const secret = token && harness ? { claudeConfig: '"$mcp_config"', env: BOARD_TOKEN_ENV } : undefined;
  const mcp = ownMcpArgs(input.argv[0]!, input.mcpUrl, input.hidden, secret);
  const decode = (value: string) => `"$(printf %s ${Buffer.from(value).toString("base64")} | base64 -d)"`;
  const keepToken =
    secret && harness === "claude-code"
      ? [
          `mcp_config="$0.mcp.json"`,
          // A tmux session killed while the CLI runs hangs up on this shell: the file goes then too.
          `trap 'rm -f -- "$mcp_config"; exit 129' HUP TERM`,
          `(umask 077; printf '%s' ${decode(ownMcpConfig(input.mcpUrl, token))} > "$mcp_config") || exit 5`,
        ]
      : secret
        ? [`${BOARD_TOKEN_ENV}=${decode(token!)}; export ${BOARD_TOKEN_ENV}`]
        : [];
  return [
    `rm -f -- "$0"`,
    `PATH=${EXTRA_PATH}:$PATH; export PATH`,
    `cd ${shQuote(input.cwd)} || exit 4`,
    ...keepToken,
    // A Ctrl-C is the CLI's alone (it interrupts a Codex turn; Claude Code quits with two). Trapped as a no-op, this
    // shell goes on to mark the session ended and leave its shell once the CLI is done, in every sh, rather than
    // exiting with it (or dying at once, as dash does with SIGINT left as it was).
    "trap : INT",
    [cli, ...(mcp ? [mcp] : []), ...args].join(" "),
    "trap - INT",
    // The shell left for reading what the CLI printed doesn't keep the token.
    ...(secret
      ? harness === "claude-code"
        ? [`rm -f -- "$mcp_config"`, "trap - HUP TERM"]
        : [`unset ${BOARD_TOKEN_ENV}`]
      : []),
    `tmux set-option -q ${ENDED_OPTION} 1`,
    `exec \${SHELL:-/bin/sh} -l`,
    "",
  ].join("\n");
}

/** Whether a tmux session of that name runs its CLI still (`running`), has a shell left after it (`ended`), or is gone. */
export async function tmuxState(
  host: DetachedHost,
  tmux: string,
  tmuxPath = "tmux",
): Promise<"running" | "ended" | "none"> {
  const target = `=${tmux}`;
  const has = await host.run(tmuxPath, ["has-session", "-t", target]);
  if (has.code !== 0) return "none";
  const ended = await host.run(tmuxPath, ["show-options", "-qv", "-t", target, ENDED_OPTION]);
  return ended.stdout.trim() === "1" ? "ended" : "running";
}

/**
 * Starts the session's script in a new detached tmux session `tmux`, in the session's folder. An ended tmux session of
 * that name (its CLI exited) is closed first; one still running is a CONFLICT. On Linux it goes through
 * `systemd-run --user --scope`, so the tmux server it may start isn't in the runner's control group; without a user
 * systemd (a container, say) it starts plainly, and lives as long as the runner does.
 */
export async function startDetached(
  host: DetachedHost,
  input: {
    tmux: string;
    cwd: string;
    script: string;
    tmuxPath: string;
    /** Awaited right before tmux starts it, after its script is written; throwing starts nothing (a start lease). */
    beforeStart?: () => Promise<void>;
  },
): Promise<void> {
  const state = await tmuxState(host, input.tmux, input.tmuxPath);
  if (state === "running") throw new AppError("CONFLICT", `The session is already running on ${host.machine()}`);
  if (state === "ended") await host.run(input.tmuxPath, ["kill-session", "-t", `=${input.tmux}`]);

  mkdirSync(host.scriptsDir, { recursive: true, mode: 0o700 });
  const file = join(host.scriptsDir, `${input.tmux}-${randomBytes(4).toString("hex")}.sh`);
  writeFileSync(file, input.script, { mode: 0o600 });
  chmodSync(file, 0o600);
  const tmuxArgs = ["new-session", "-d", "-s", input.tmux, "-c", input.cwd, "sh", "-l", file];
  /** The start lease's last word, right before each try at starting tmux; refused, the script goes. */
  const lastWord = async () => {
    try {
      await input.beforeStart?.();
    } catch (error) {
      rmSync(file, { force: true });
      throw error;
    }
  };
  await lastWord();

  let answer: ProcessAnswer | null = null;
  if (host.platform === "linux") {
    // A unit name of its own each time: the scope of an earlier start lives on while the tmux server it started does.
    const unit = `${input.tmux}-${randomBytes(3).toString("hex")}`;
    const scoped = await host.run("systemd-run", [
      "--user",
      "--scope",
      "--quiet",
      "--collect",
      `--unit=${unit}`,
      input.tmuxPath,
      ...tmuxArgs,
    ]);
    if (scoped.code === 0) answer = scoped;
    else {
      host.log.warn(
        `[sessions] couldn't give ${input.tmux} a systemd scope of its own (${scoped.stderr.trim() || `code ${scoped.code}`}): ` +
          "it stops when the runner does",
      );
    }
  }
  if (!answer) {
    // Asked again: the systemd try took its time, in which a stop or give-up may have come, or the grant run out.
    if (host.platform === "linux") await lastWord();
    answer = await host.run(input.tmuxPath, tmuxArgs);
  }
  if (answer.code !== 0) {
    rmSync(file, { force: true });
    throw new AppError(
      "VALIDATION",
      `tmux couldn't start the session on ${host.machine()}: ${answer.stderr.trim() || `code ${answer.code}`}`,
    );
  }
}
