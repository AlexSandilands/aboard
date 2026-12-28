import type { RunModelUsage } from "../usage/runUsage.ts";
import {
  ACTOR_HEADER,
  BRAND,
  brandEnv,
  HEADLESS_CAPABILITIES,
  type AgentHarness,
  type CliEffort,
  type DriverCapabilities,
} from "@repo/contracts";
import { childEnvironment } from "../childEnv.ts";
import { claudeFailure, readClaudeResult, runClaude } from "./claudeCli.ts";
import { RUN_SERVER_NAME, type HookSlice, type ResultBox } from "../../mcp/runTokens.ts";
import { claudeMcpEntries, mcpServerKey, otherBoardNames } from "./userMcp.ts";

// Sail's headless agent: Claude Code (`claude -p`) doing real work in a worktree the board made for the run.
// Unlike the board's reviewer it keeps its session, so the user can resume it with `claude --resume <id>`, and it
// keeps the user's own MCP servers, with the board that started it in place of their registration of it (`ownMcp`).

/**
 * How much a headless agent may do: work on the code, only read it (and call the extra tools it is given), or have
 * no tools at all and answer from its prompt (no built-in tools, no MCP servers).
 */
export type AgentAccess = "edit" | "read-only" | "none";

/**
 * What the prompt of a no-tools run says about tools. It holds on every CLI: one that can't be started with no tools
 * runs such a request read-only in an empty folder (noToolsFallback), where "you have no tools" wouldn't be true.
 */
export const NO_TOOLS_LINE =
  "Everything you need is below: answer from it alone, without reading files or running commands.";

/** Read files, search, and read-only git. Everything else is denied by `--permission-mode dontAsk`. */
export const READ_ONLY_TOOLS = [
  "Read",
  "Grep",
  "Glob",
  "Bash(git diff *)",
  "Bash(git log *)",
  "Bash(git show *)",
  "Bash(git status *)",
  "Bash(git merge-base *)",
  "Bash(git rev-parse *)",
];

/**
 * What an isolated run may use, and the only built-in tools it has: no shell. Allow rules add up, so with one a global
 * `Bash` rule in the user's own settings (which stay, as some carry the login) would let a reviewer commit or push. Its
 * git history comes from the board's folder tools instead (`gitToolsLine`).
 */
export const ISOLATED_TOOLS = ["Read", "Grep", "Glob"];

/** The built-in tools a locked-down run has at all, so a global allow rule of the user's (WebFetch, say) finds no tool. */
const UNTRUSTED_BUILTINS = "Read,Grep,Glob,Bash";

/**
 * What every read-only agent is denied, whatever allows it: the edit tools, and git's `--output`, which makes `diff`,
 * `log` and `show` write their result to any file. Matched as the command is written, so a guard rail like pushDenyRules.
 */
export const READ_ONLY_DENIED = ["Edit", "Write", "NotebookEdit", "Bash(git *--output*)"];

/** What an agent with edit access may use without asking. `--permission-mode acceptEdits` covers file edits. */
export const EDIT_TOOLS = [
  "Read",
  "Grep",
  "Glob",
  "Edit",
  "Write",
  "NotebookEdit",
  "Bash",
  "TodoWrite",
  "Task",
  "WebFetch",
  "WebSearch",
  // This board, so the agent can move its task, keep its plan current and link its PR.
  `mcp__${BRAND.id}`,
];

/**
 * Git and gh commands no Sail agent may run, whatever it was allowed: force-pushes, pushes that delete or
 * mirror refs, pushes to the default branch, and merging pull requests (docs/decisions/0008-autopilot-engine.md).
 * Deny rules win over allow rules. They match the command as written, so they are a guard rail, not a sandbox:
 * the prompt says the same, and the worktree's branch never tracks the default branch.
 */
export function pushDenyRules(defaultBranch: string | null): string[] {
  // `git -C <dir> push` is written differently, so it needs its own rules.
  const push = (pattern: string) =>
    ["git push", "git -C * push"].flatMap((cmd) => [`Bash(${cmd} ${pattern})`, `Bash(${cmd} * ${pattern})`]);
  const rules = [
    ...push("--force*"),
    ...push("-f"),
    ...push("-f *"),
    // A refspec starting with + forces that ref.
    ...push("+*"),
    ...push("--mirror*"),
    ...push("--delete*"),
    // Not `:*` for `git push origin :branch`: a rule ending in `:*` is Claude Code's prefix syntax and would deny
    // every push.
    ...push("-d *"),
    "Bash(gh pr merge*)",
    "Bash(gh api *merge*)",
  ];
  if (defaultBranch) {
    for (const ref of [defaultBranch, `refs/heads/${defaultBranch}`]) {
      for (const pattern of [ref, `${ref} *`, `*:${ref}`, `*:${ref} *`]) {
        rules.push(...push(pattern));
      }
    }
  }
  return rules;
}

/**
 * What an agent that reads untrusted text may use, instead of the read-only list. The file tools reach only the working
 * directory (a bare `Read` reaches any file the user can). git is limited to three exact commands: `git diff`, `show`
 * and `log` take any path, so they read any file (a path outside the work tree makes `diff` compare files) and write
 * any file (`--output=`). What it works on comes from the board's run tools (Orchestrate's `pr_diff`).
 */
const UNTRUSTED_TOOLS = [
  "Read(./**)",
  "Grep(./**)",
  "Glob(./**)",
  "Bash(git rev-parse HEAD)",
  "Bash(git status --short)",
  "Bash(git log --oneline -20)",
];

/** Tells an agent with no shell which of the board's folder tools (mcp/workspaceTools.ts) stands for which git command. */
export const gitToolsLine = (toolName: (tool: string) => string): string =>
  `You can't run commands: where you are told to run a git command, call the matching tool instead (git merge-base: ${toolName("git_merge_base")}; git diff: ${toolName("git_diff")}; git status: ${toolName("git_status")}; git log: ${toolName("git_log")}; git show: ${toolName("git_show")}).`;

/** A run tool's name in Claude Code. */
const runToolName = (tool: string) => `mcp__${RUN_SERVER_NAME}__${tool}`;

/**
 * The flags that hold an isolated Claude Code run to reading, whatever the user's settings allow: no shell, no edit
 * tools, only the run's MCP server, and none of the checkout's settings (its allow rules and hooks).
 */
export function isolationArgs(runTools: AgentArgsInput["runTools"] | null): string[] {
  return [
    "--strict-mcp-config",
    ...(runTools ? ["--mcp-config", runTools.configPath] : []),
    "--setting-sources",
    "user",
    "--tools",
    ISOLATED_TOOLS.join(","),
    ...(runTools?.workspace ? ["--append-system-prompt", gitToolsLine(runToolName)] : []),
  ];
}

export interface AgentArgsInput {
  access: AgentAccess;
  /**
   * `--max-budget-usd`, for the runs with a small fixed limit (Ask, a checklist's draft). Absent is no limit: the
   * timeout stops the run.
   */
  budgetUsd?: number;
  /** The board assigns it, so the session can be linked before the run ends. */
  sessionId: string;
  /** As `--model` takes it; null keeps the CLI's default. */
  model: string | null;
  /** As `--effort` takes it; absent or null keeps the CLI's default. */
  effort?: CliEffort | null;
  /** The session's display name (`--name`), so it reads as something in `claude --resume` and Claude Code's UI. */
  name?: string | null;
  defaultBranch: string | null;
  /** Allowed on top of the access's own list, e.g. `Bash(gh pr review *)` for a read-only reviewer. */
  tools?: readonly string[];
  /** Denied on top of the push rules, e.g. a ticket import's tools it may not call. */
  deniedTools?: readonly string[];
  /**
   * The user's MCP servers in this CLI that `tools` doesn't name, as its own listing gives them. A read-only Codex run
   * with tools of the user's keeps their config (where the server and its login are) and switches these off, so it
   * refuses to run without the list.
   */
  otherMcpServers?: readonly string[];
  /** A JSON schema the agent's final answer must match (`--json-schema`). */
  outputSchema?: object | null;
  /**
   * Where the schema was written, for a CLI that reads it from a file (`HeadlessDriver.schemaFile`); withDriverArgs
   * writes it.
   */
  outputSchemaPath?: string;
  /**
   * A read-only run held apart from the user's setup (the `readOnly` capability): none of their MCP servers, the
   * checkout's settings or a CLI's own hosted tools; only the run tools, when it has them. It may read any file and all
   * of git's history. For input the user trusts (a task's diff, a PR review); `untrusted` locks down further.
   * Read-only agents only.
   */
  isolated?: boolean;
  /** Nothing to resume: the CLI keeps no session (a reviewer's verdict, a settings answer). */
  ephemeral?: boolean;
  /**
   * The agent reads text anyone can write, so a prompt injection could try to steal or misuse what it can reach: it
   * gets no MCP servers (the board's included), no settings from the checkout, only exact git commands, and file tools
   * that reach only its own worktree. Read-only agents only.
   */
  untrusted?: boolean;
  /**
   * The board's run tools (docs/decisions/0013-board-served-run-tools.md): the run's `/mcp/run` URL, and an MCP config
   * file naming only that server with the run's token (runToolsMcpConfig), for a CLI that reads one. The token itself
   * reaches a CLI that reads it from its environment as RUN_TOKEN_ENV. The run's tools are all allowed: the endpoint
   * serves only those its operation may use. `workspace` says the run's folder is among them (the workspace slice).
   */
  runTools?: { url: string; configPath: string; workspace?: boolean };
  /**
   * For a run that keeps the user's servers: the MCP endpoint of the board that started it, and an MCP config file
   * naming it, under the board's own name, so it takes the place of whatever registration the user has under that name
   * (another board's, a sandbox's real one, none on a machine set up only as a runner). The executor sets it
   * (keepsUserMcpServers). `token` says the board has a token: the file carries it, and a CLI given only the URL
   * (Codex) reads it from BOARD_TOKEN_ENV. `hidden` names the user's other entries for a board (otherBoardNames), which
   * the run switches off so it has exactly one.
   */
  ownMcp?: { url: string; configPath: string; token: boolean; hidden?: readonly string[] };
  /** Folders outside the working folder the run may read (e.g. a task's screenshots). */
  readDirs?: readonly string[];
}

/** The environment variable a CLI that reads MCP tokens from its environment (Codex) is given the board's token in. */
export const BOARD_TOKEN_ENV = brandEnv("BOARD_TOKEN");

/**
 * Whether a run keeps the user's own MCP servers, and so their registration under the board's name, which the run's
 * `ownMcp` replaces: an edit, or a read-only run that is neither isolated nor untrusted. A no-tools run gets none.
 */
export const keepsUserMcpServers = (input: Pick<AgentArgsInput, "access" | "isolated" | "untrusted">): boolean =>
  input.access === "edit" || (input.access === "read-only" && !input.isolated && !input.untrusted);

/**
 * An MCP config with only this board's server, for `--mcp-config`. It carries the board's API token when one is set,
 * so it goes in a file of the runner's, not on the command line. With `actor`, the board records everything the run
 * writes as that actor, whatever the agent passes.
 */
export function boardMcpConfig(url: string, token: string | null, actor?: string): string {
  const headers = {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(actor ? { [ACTOR_HEADER]: actor } : {}),
  };
  const server = { type: "http", url, ...(Object.keys(headers).length > 0 ? { headers } : {}) };
  return JSON.stringify({ mcpServers: { [BRAND.id]: server } });
}

/**
 * The MCP config of a run's board-served tools, for `--mcp-config`: only the run's server, with its token in a header.
 * It goes in a file of the runner's, outside the worktree, never on the command line.
 */
export function runToolsMcpConfig(url: string, token: string): string {
  return JSON.stringify({
    mcpServers: { [RUN_SERVER_NAME]: { type: "http", url, headers: { Authorization: `Bearer ${token}` } } },
  });
}

/**
 * Environment for a run whose tools come from an MCP server it can't work without: one of the user's that its extra
 * tools name (a filled tool slot, say), or the board's run tools. `claude -p` connects MCP servers in the background,
 * so a slow one's tools may not be there on the first turn, and a locked-down run has no ToolSearch to find them
 * later; this makes it connect them first. Not for a run that gets no servers (`none`), nor for one that only needs
 * the board's, so those aren't held up by every other server the user has. A locked-down run with run tools has only
 * the board's local servers, so waiting costs it nothing.
 */
export function mcpWaitEnv(
  input: Pick<AgentArgsInput, "access" | "untrusted" | "tools"> & { runTools?: boolean | undefined },
): Record<string, string> {
  if (input.access === "none") return {};
  if (input.runTools) return { MCP_CONNECTION_NONBLOCKING: "false" };
  if (input.access === "read-only" && input.untrusted) return {};
  const board = `mcp__${BRAND.id}`;
  const userServer = (input.tools ?? []).some(
    (tool) => tool.startsWith("mcp__") && tool !== board && !tool.startsWith(`${board}__`),
  );
  return userServer ? { MCP_CONNECTION_NONBLOCKING: "false" } : {};
}

/** `claude -p` arguments for a Sail agent run. The prompt goes over stdin. */
export function agentArgs(input: AgentArgsInput): string[] {
  const readOnly = input.access === "read-only";
  const none = input.access === "none";
  const lockedDown = readOnly && input.untrusted;
  // Isolated but trusted: any file and git's history, with no shell and no MCP servers but the run's.
  const isolated = readOnly && !input.untrusted && Boolean(input.isolated);
  // A no-tools run gets none, run tools included.
  const runTools = none ? null : (input.runTools ?? null);
  const mcpConfigs = [
    ...(runTools ? [runTools.configPath] : []),
    ...(!lockedDown && !isolated && !none && input.ownMcp ? [input.ownMcp.configPath] : []),
  ];
  return [
    "-p",
    "--output-format",
    "json",
    ...(input.outputSchema ? ["--json-schema", JSON.stringify(input.outputSchema)] : []),
    // dontAsk denies everything not allowed; acceptEdits also takes file edits without asking.
    "--permission-mode",
    readOnly || none ? "dontAsk" : "acceptEdits",
    // No tools: an empty built-in list, and no MCP servers started, so the agent works from its prompt alone.
    ...(none ? ["--tools", "", "--strict-mcp-config"] : []),
    ...(none
      ? []
      : [
          "--allowedTools",
          ...(readOnly
            ? input.untrusted
              ? UNTRUSTED_TOOLS
              : isolated
                ? ISOLATED_TOOLS
                : [...READ_ONLY_TOOLS, `mcp__${BRAND.id}`]
            : EDIT_TOOLS),
          ...(runTools ? [`mcp__${RUN_SERVER_NAME}`] : []),
          ...(input.tools ?? []),
        ]),
    "--disallowedTools",
    ...(readOnly ? READ_ONLY_DENIED : []),
    ...pushDenyRules(input.defaultBranch),
    ...(input.deniedTools ?? []),
    // The user's other entries for a board: a rule naming the server alone takes away all of its tools.
    ...(input.ownMcp?.hidden ?? []).map((name) => `mcp__${mcpServerKey(name)}`),
    ...(input.readDirs?.length ? ["--add-dir", ...input.readDirs] : []),
    // No MCP servers, and none of the settings the checkout carries: a branch's .claude/settings.json could allow
    // anything or run hooks, for anyone who can push to it. The user's own settings stay (some set up the login), so
    // only the built-in tools it needs are available: a global allow rule for WebFetch or the like finds no tool.
    // With run tools, those are the only MCP servers it gets.
    ...(isolated
      ? isolationArgs(runTools)
      : lockedDown
        ? [
            "--strict-mcp-config",
            ...(mcpConfigs.length > 0 ? ["--mcp-config", ...mcpConfigs] : []),
            "--setting-sources",
            "user",
            "--tools",
            UNTRUSTED_BUILTINS,
          ]
        : // Any other run keeps the user's servers and gets the run's on top.
          mcpConfigs.length > 0
          ? ["--mcp-config", ...mcpConfigs]
          : []),
    ...(input.budgetUsd === undefined ? [] : ["--max-budget-usd", String(input.budgetUsd)]),
    "--session-id",
    input.sessionId,
    // Nothing to resume: a no-tools run has no worktree or card, so its transcript would only pile up.
    ...(none || input.ephemeral ? ["--no-session-persistence"] : []),
    ...(input.model ? ["--model", input.model] : []),
    ...(input.effort ? ["--effort", input.effort] : []),
    ...(input.name ? ["--name", input.name] : []),
  ];
}

/** How a headless agent run ended. */
export interface AgentOutcome {
  ok: boolean;
  /** Why it failed, when it did. */
  error: string | null;
  /** The agent's final message. */
  result: string | null;
  /** The structured output, when an output schema was given. */
  output: unknown;
  sessionId: string | null;
  costUsd: number | null;
  /** Tokens by model, as the run's own output reports them; empty when it reports none. */
  usage: RunModelUsage[];
  /** What the run's detail should say about how it ran (a conversation that can't be reopened, refused calls). */
  notes?: string[];
}

/** Reads `--output-format json` stdout. A run that stopped (budget, turn limit) still reports what it cost. */
export function parseAgentOutput(stdout: string, wantsOutput: boolean): AgentOutcome {
  const out = readClaudeResult(stdout);
  const failed = out.isError || (wantsOutput && out.structuredOutput === undefined);
  return {
    ok: !failed,
    error: failed ? claudeFailure(out, "agent") : null,
    result: out.result,
    output: out.structuredOutput,
    sessionId: out.sessionId,
    costUsd: out.costUsd,
    usage: out.usage,
  };
}

export interface AgentJob {
  cli: string | null;
  /** The CLI's name on PATH when `cli` isn't set, and how errors name it. Claude Code's unless given. */
  command?: string;
  label?: string;
  cwd: string;
  prompt: string;
  args: string[];
  timeoutMs: number;
  /** Each line of stdout as it comes. */
  onStdoutLine?: (line: string) => void;
  /** Added to the server's environment once the board's own variables are out, e.g. the push guard's (armPushGuard). */
  env?: Record<string, string>;
  /** Ends the agent and what it started when aborted (the task was stopped). */
  signal?: AbortSignal;
}

/** Board-served run tools minted by the headless executor for one run. */
export interface MintedRunTools {
  url: string;
  token: string;
  configPath: string;
  /** The run's folder is served as tools (the workspace slice). */
  workspace?: boolean;
  /** Where the result tool keeps the run's answer (the result slice), when it has one. */
  result?: ResultBox;
}

/**
 * Everything a driver receives when it runs a job itself (`HeadlessDriver.run`). Run-tool minting and cleanup happen
 * in the executor around the call; the driver receives the minted endpoint and token (when the job asked for run tools)
 * and never has to revoke them.
 */
export interface DriverRunJob {
  /** The provider's CLI path from Settings → Providers; null looks it up on PATH. */
  cli: string | null;
  cwd: string;
  /** Folders outside `cwd` the run may read (e.g. a task's screenshot folders). Always present (empty when none). */
  readDirs: readonly string[];
  prompt: string;
  /** The run's parameters: access, budget, session id, model, effort, schema, isolation, tool rules, etc. */
  input: AgentArgsInput;
  /** The user's home folder, where a CLI keeps the MCP servers they set up (absent where nothing gave it). */
  userHome?: string;
  timeoutMs: number;
  /** Extra environment variables on top of childEnvironment (push guard, MCP wait, RUN_TOKEN_ENV when applicable). */
  env: Record<string, string>;
  /** Ends the agent and what it started when aborted. */
  signal?: AbortSignal;
  /** Awaited right before the agent's process is started: a throw starts nothing (the start lease, ADR 0048). */
  beforeSpawn?: () => Promise<void>;
  /** Called as soon as the run learns its session id, for a driver whose CLI picks its own. */
  onSessionId?: (sessionId: string) => void;
  /** Present when the job asked for board-served run tools (`/mcp/run`), minted by the executor for this run. */
  runTools?: MintedRunTools;
  /**
   * The board that started the run, for a run that keeps the user's MCP servers (`ownMcp`): its MCP endpoint and API
   * token, which a conversation driver hands its agent under the board's name, in place of the user's registration.
   */
  boardMcp?: { url: string; token: string | null };
  /**
   * Mints the token a conversation driver's lockdown hook asks `/mcp/run/hook` with, answering by `slice`, and that
   * endpoint's URL. The driver revokes it when the run ends. Absent where the board's run tools aren't.
   */
  mintHook?: (slice: HookSlice) => { url: string; token: string; revoke: () => void };
}

/**
 * One harness's headless driver: either a one-shot CLI (`args` + `parse`, driven by the executor's default path) or a
 * driver that runs the job itself (`run`, e.g. a conversation protocol like ACP).
 */
export interface HeadlessDriver {
  harness: AgentHarness;
  /** Its name on PATH. */
  command: string;
  /**
   * The CLI reads the run tools' token (RUN_TOKEN_ENV) and the board's (BOARD_TOKEN_ENV) from its environment rather
   * than from a config file. Only then does the executor put them there, where every process the agent starts would
   * inherit them.
   */
  runTokenFromEnv?: boolean;
  /** How runs and errors name it. */
  label: string;
  capabilities: DriverCapabilities;
  /**
   * Why this CLI can't be given the board's own server (`ownMcp`) for this run, or null. The executor asks before a
   * run that has one, and a reason refuses the run, so it never starts on whatever the user's registration names.
   */
  ownMcpRefusal?: (ctx: { input: AgentArgsInput; userHome: string }) => Promise<string | null>;
  /**
   * The user's entries in this CLI's config that a run in `cwd` with the board's own server (`ownMcp`, at `url`) would
   * see as a second board (otherBoardNames). The executor puts them in `ownMcp.hidden`.
   */
  otherBoards?: (ctx: { userHome: string; cwd: string; url: string }) => Promise<string[]>;
  /** The CLI reads the output schema from a file (`outputSchemaPath`), which withDriverArgs writes in strict form. */
  schemaFile?: "strict";
  /** The argv for a run; the prompt goes over stdin. `sessionId` is ignored without `presetSessionId`. */
  args?(input: AgentArgsInput): string[];
  /** The run's outcome; with the run's output schema, its structured output is checked for and read. */
  parse?(stdout: string, outputSchema?: object | null): AgentOutcome;
  /** The session id a stdout line reports, for a CLI that picks its own. */
  sessionIdOf?(line: string): string | null;
  /** Optional: run the job directly instead of going through `withDriverArgs` + `runAgent` + `parse`. */
  run?(job: DriverRunJob): Promise<AgentOutcome>;
  /**
   * Tools the board serves in place of the CLI's own: the run's folder (`workspace`: listing, searching, git history,
   * for a read-only run that gets no shell; `isolated` where only those runs get none) and its answer (`result`: the
   * result tool, for a run with an output schema on a CLI that takes none). The executor mints them with the run's
   * tools.
   */
  serves?: { workspace: boolean | "isolated"; result: boolean };
}

/** A one-shot CLI driver whose argv and stdout parser are always present. */
export interface ArgvHeadlessDriver extends HeadlessDriver {
  args(input: AgentArgsInput): string[];
  parse(stdout: string, outputSchema?: object | null): AgentOutcome;
}

/** Claude Code (`claude -p`): every capability. */
export const claudeDriver: ArgvHeadlessDriver = {
  harness: "claude-code",
  command: "claude",
  label: "Claude Code",
  capabilities: HEADLESS_CAPABILITIES["claude-code"],
  args: agentArgs,
  parse: (stdout, outputSchema) => parseAgentOutput(stdout, Boolean(outputSchema)),
  serves: { workspace: "isolated", result: false },
  otherBoards: async ({ userHome, cwd, url }) => otherBoardNames(await claudeMcpEntries(userHome, cwd), url),
};

/** Runs one headless agent to the end and returns its stdout. */
export type RunAgent = (job: AgentJob) => Promise<string>;

export const runHeadlessAgent: RunAgent = (job) =>
  // A missing credential must fail the push instead of waiting for input nobody will type.
  runClaude({ ...job, env: childEnvironment({ ...job.env, GIT_TERMINAL_PROMPT: "0" }) });
