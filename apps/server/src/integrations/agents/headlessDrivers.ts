import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_HARNESSES,
  BRAND,
  HEADLESS_CAPABILITIES,
  userMcpServers,
  versionAtLeast,
  type AgentHarness,
} from "@repo/contracts";
import { RUN_SERVER_NAME, RUN_TOKEN_ENV } from "../../mcp/runTokens.ts";
import {
  BOARD_TOKEN_ENV,
  claudeDriver,
  type AgentArgsInput,
  type AgentOutcome,
  type ArgvHeadlessDriver,
  type HeadlessDriver,
} from "./headlessAgent.ts";
import { antigravityAcpProfile } from "../acp/antigravity.ts";
import { createAcpDriver } from "../acp/driver.ts";
import { fromStrict, strictSchema } from "./strictSchema.ts";
import { messageOf } from "../util.ts";
import { codexRunUsage } from "../usage/runUsage.ts";
import {
  antigravityAcpServers,
  codexConfigEntries,
  codexServerIsCommand,
  codexUserMcpArgs,
  otherBoardNames,
} from "./userMcp.ts";

// Sail's headless runs on harnesses other than Claude Code: `codex exec`, the Copilot CLI and Antigravity's `agy acp`.
// None can be held to as much as `claude -p` (the untrusted-input lockdown, tool rules, a budget): what each can do is
// HEADLESS_CAPABILITIES in contracts, and the resolver only picks a provider that can do what the run needs
// (resolveOperationModel). See docs/features/sail.md#runners.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One JSONL line as an object with a `type`, or null for anything else (a warning the CLI printed, a blank). */
function event(line: string): { type: string; [key: string]: unknown } | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && typeof (parsed as { type?: unknown }).type === "string") {
      return parsed as { type: string };
    }
  } catch {
    // Not JSON after all.
  }
  return null;
}

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value : null);
const field = (value: unknown, key: string): unknown =>
  value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;

/** An error's own text is cut here, as in claudeFailure. */
const MAX_FAILURE_TEXT = 500;
const clip = (message: string) =>
  message.length > MAX_FAILURE_TEXT ? `${message.slice(0, MAX_FAILURE_TEXT)}…` : message;

// ── Codex ────────────────────────────────────────────────────────────────

/**
 * `codex exec` arguments. Edit access runs without Codex's sandbox: its workspace-write sandbox keeps git's own
 * folders read-only (and a worktree's live outside it), so the agent couldn't commit or push. With both git dirs added
 * as writable roots it does commit and push over HTTPS (checked on codex-cli 0.166.0), but then only the worktree,
 * those roots and temp are writable: `~/.cache` and `~/.local/share` are read-only, where package managers keep their
 * stores, so an edit run that installs or tests would fail. Hence the sandbox stays off.
 * That is the access a Claude Code edit run has too (Bash allowed outright); the push guard still refuses force, delete
 * and default-branch pushes, and only the prompt says not to run `gh pr merge`. Read-only runs keep the read-only
 * sandbox (no writes, no network for its shell); an isolated or untrusted one also drops the user's config and rules
 * and Codex's hosted web search and apps (codexIsolationArgs), and where it can has its file reads confined by a
 * permission profile in place of that sandbox (codexReadProfileArgs). The schema goes in a file (`--output-schema`), in
 * strict mode. The effort is the config key `model_reasoning_effort` (`codex exec` has no flag for it). `-` reads the
 * prompt from stdin. Checked against codex-cli 0.166.0 (docs/features/sail.md#headless-drivers).
 */
export function codexArgs(input: AgentArgsInput): string[] {
  const edit = input.access === "edit";
  const isolated = codexIgnoresUserConfig(input);
  // Tools of the user's own MCP servers (a ticket import's, an automation's): a read-only run keeps their config, where
  // the server and its login are, with every other server of theirs switched off (codexUserMcpArgs).
  const userTools = userMcpServers(input.tools, BRAND.id).length > 0;
  if (userTools && !edit && !input.otherMcpServers) {
    throw new Error("Codex can't run with your own MCP servers until the board has listed them (codex mcp list)");
  }
  // Never beside the user's config, whoever set it: there the profile might not hold (codexCanConfineReads).
  const confined = codexTakesReadProfile(input) ? input.confinedReads : undefined;
  return [
    "exec",
    "--json",
    // A task-less run works in an empty folder that isn't a repository.
    "--skip-git-repo-check",
    // One or the other: Codex refuses a profile beside `--sandbox`.
    ...(confined ? codexReadProfileArgs(confined.alsoRead) : ["--sandbox", edit ? "danger-full-access" : "read-only"]),
    ...(isolated ? codexIsolationArgs({ keepConfig: userTools }) : []),
    ...(userTools
      ? codexUserMcpArgs(input.tools ?? [], { readOnly: !edit, otherServers: input.otherMcpServers ?? [] })
      : []),
    ...(input.ephemeral ? ["--ephemeral"] : []),
    ...(input.outputSchemaPath ? ["--output-schema", input.outputSchemaPath] : []),
    ...(input.model ? ["--model", input.model] : []),
    ...(input.effort ? ["-c", `model_reasoning_effort=${input.effort}`] : []),
    ...(input.runTools ? codexRunToolsArgs(input.runTools.url, { configIgnored: isolated }) : []),
    // The board that started the run, over whatever the user's config says of a server by its name. A config that
    // is ignored (isolated, run tools) has none to replace.
    ...(codexTakesOwnMcp(input) ? codexOwnMcpArgs(input.ownMcp!) : []),
    "-",
  ];
}

/** A read-only run held apart from the user's setup: it drops their config (codexIsolationArgs). */
const codexIgnoresUserConfig = (input: AgentArgsInput): boolean =>
  input.access !== "edit" && Boolean(input.isolated || input.untrusted);

/** The first codex-cli release the read profile was checked on (docs/features/sail.md#headless-drivers). */
const CODEX_READ_PROFILE_SINCE = "0.180.0";

/**
 * The profile's name. Codex merges profiles of one name across its config layers, a system-wide `/etc/codex/config.toml`
 * included, so a common name could be widened by somebody's own profile.
 */
const CODEX_READ_PROFILE = `${BRAND.id}-confined-reads`;

/**
 * A read-only run without the user's config: OpenAI's docs say a `sandbox_mode` in any config Codex loads switches the
 * profile off without a word, so a run that keeps the config (tools of the user's own MCP servers) never takes it.
 */
const codexTakesReadProfile = (input: AgentArgsInput): boolean =>
  codexIgnoresUserConfig(input) && userMcpServers(input.tools, BRAND.id).length === 0;

/**
 * Whether `codex exec` can confine this run's file reads: on Linux, from the version it was checked on. A version that
 * can't be read, or a pre-release of that first one, doesn't count, and is said: nothing else would show that a run on
 * Linux wasn't confined.
 */
export async function codexCanConfineReads(ctx: {
  input: AgentArgsInput;
  platform: NodeJS.Platform;
  version: () => Promise<string | null>;
}): Promise<{ confined: boolean; why?: string }> {
  if (ctx.platform !== "linux" || !codexTakesReadProfile(ctx.input)) return { confined: false };
  const no = (reason: string) => ({
    confined: false,
    why: `This run's file reads weren't confined, so Codex could read files outside its folder: ${reason}, and confining them takes codex-cli ${CODEX_READ_PROFILE_SINCE} or later.`,
  });
  let printed: string;
  try {
    printed = (await ctx.version())?.trim() ?? "";
  } catch (error) {
    return no(`its version couldn't be read (${messageOf(error)})`);
  }
  const found = /^codex-cli (\d+\.\d+\.\d+)(-\S+)?/.exec(printed);
  if (!found) return no(`its version couldn't be read (it printed ${JSON.stringify(printed.slice(0, 100))})`);
  const [, release, pre] = found;
  const tried =
    versionAtLeast(release!.split(".").map(Number), CODEX_READ_PROFILE_SINCE) &&
    !(pre && release === CODEX_READ_PROFILE_SINCE);
  return tried ? { confined: true } : no(`it is ${found[0]}`);
}

/**
 * A permission profile in place of `--sandbox read-only`: no writes and no network either, and the shell, `view_image`
 * and subagents see only the system's own folders (`:minimal`), the working folder and `alsoRead`. Checked on codex-cli
 * 0.180.0 on Linux (docs/features/sail.md#headless-drivers). JSON strings are valid TOML ones.
 */
function codexReadProfileArgs(alsoRead: readonly string[]): string[] {
  const readable = [":minimal", ":workspace_roots", ...alsoRead].map((path) => `${JSON.stringify(path)}="read"`);
  return [
    "-c",
    `default_permissions=${JSON.stringify(CODEX_READ_PROFILE)}`,
    "-c",
    `permissions.${CODEX_READ_PROFILE}.filesystem={${readable.join(", ")}}`,
  ];
}

/** Whether the run puts the board's own server over the user's entry: one that keeps their config, without run tools. */
const codexTakesOwnMcp = (input: AgentArgsInput): boolean =>
  Boolean(input.ownMcp) && !codexIgnoresUserConfig(input) && !input.runTools;

/**
 * Codex merges a `-c mcp_servers.<id>.*` key into the user's entry of that name rather than replacing it, a whole-table
 * `-c` included (checked on codex-cli 0.174.0). An entry registered as a command (a stdio bridge such as mcp-remote)
 * then fails Codex's config load ("url is not supported for stdio") and no override can drop its `command`, so such a
 * run is refused before it starts, saying how to register the board instead. Reads `config.toml` under CODEX_HOME,
 * else ~/.codex; a project's own `.codex/config.toml` isn't looked at.
 */
export async function codexOwnMcpRefusal(ctx: { input: AgentArgsInput; userHome: string }): Promise<string | null> {
  if (!codexTakesOwnMcp(ctx.input)) return null;
  const home = process.env.CODEX_HOME || join(ctx.userHome, ".codex");
  const toml = await readFile(join(home, "config.toml"), "utf8").catch(() => null);
  if (toml === null || !codexServerIsCommand(toml, BRAND.id)) return null;
  // Not this board's URL as the one to register: from a sandbox or a runner it isn't the board the user works with.
  return `Codex has "${BRAND.id}" set up as a command in its config.toml, and a run can't swap that for the board that started it. Set it up by its URL instead: codex mcp remove ${BRAND.id}, then codex mcp add ${BRAND.id} --url <your board's /mcp URL> (this board's is ${ctx.input.ownMcp!.url}).`;
}

/**
 * The board's own server for `codex exec`, by its name, so it replaces the user's entry of that name, if any. The token
 * isn't on the command line, where any local process can read it: Codex sends the BOARD_TOKEN_ENV variable, which the
 * executor sets (`runTokenFromEnv`), as the bearer token. Its tools are approved up front, as a Claude Code run allows
 * `mcp__<board>`: `codex exec` cancels a call to a tool without `readOnlyHint` ("interactive approval is unavailable in
 * exec mode", every board write) on a server it has no approval for, which an entry made on the command line never has
 * (checked on codex-cli 0.174.0). The keys merge into the user's entry of that name: `enabled=true` switches on one
 * they turned off, but headers they set on it are kept (an empty table doesn't clear them), and one set up as a command
 * can't be overridden at all (codexOwnMcpRefusal).
 */
export function codexOwnMcpArgs(own: NonNullable<AgentArgsInput["ownMcp"]>): string[] {
  const server = `mcp_servers.${BRAND.id}`;
  return [
    "-c",
    `${server}.url=${JSON.stringify(own.url)}`,
    ...(own.token ? ["-c", `${server}.bearer_token_env_var=${JSON.stringify(BOARD_TOKEN_ENV)}`] : []),
    "-c",
    `${server}.enabled=true`,
    "-c",
    `${server}.default_tools_approval_mode="approve"`,
    // The user's other entries for a board. A key that isn't a bare TOML key is quoted.
    ...(own.hidden ?? []).flatMap((name) => [
      "-c",
      `mcp_servers.${/^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name)}.enabled=false`,
    ]),
  ];
}

/**
 * A read-only `codex exec` held apart from the user's setup: none of their `config.toml` (so none of their MCP
 * servers) or exec-policy rules, no hosted web search (a tool of the model's, outside the sandbox) and no apps
 * connector. With `--sandbox read-only` it still reads any file the user can; the untrusted lockdown takes the read
 * profile too (codexReadProfileArgs). A run with tools of the user's own MCP servers keeps the config (`keepConfig`),
 * which is where those servers and their logins are, and switches off every server it doesn't name instead
 * (codexUserMcpArgs).
 */
export function codexIsolationArgs(opts: { keepConfig?: boolean } = {}): string[] {
  return [
    ...(opts.keepConfig ? [] : ["--ignore-user-config"]),
    "--ignore-rules",
    "-c",
    'web_search="disabled"',
    "--disable",
    "apps",
  ];
}

/**
 * The board's run tools for `codex exec`: none of the user's `config.toml` (so none of their MCP servers, the board's
 * included), and the run's endpoint as the one server. The token isn't on the command line, where any local process
 * can read it: Codex sends the RUN_TOKEN_ENV variable as the bearer token. `--ignore-user-config` still uses the
 * login under CODEX_HOME. Its tools are approved up front: in the read-only sandbox Codex otherwise asks before a tool
 * call without `readOnlyHint`, and with nobody to answer the call fails; the endpoint serves only the tools the run may
 * use. Checked against codex-cli 0.166.0 (docs/features/sail.md#headless-drivers).
 */
export function codexRunToolsArgs(url: string, opts: { configIgnored?: boolean } = {}): string[] {
  const server = `mcp_servers.${RUN_SERVER_NAME}`;
  return [
    ...(opts.configIgnored ? [] : ["--ignore-user-config"]),
    "-c",
    `${server}.url=${JSON.stringify(url)}`,
    "-c",
    `${server}.bearer_token_env_var=${JSON.stringify(RUN_TOKEN_ENV)}`,
    "-c",
    `${server}.default_tools_approval_mode="approve"`,
  ];
}

/**
 * An error's text. A refusal from the API arrives as the response body in a string
 * (`{"type":"error","error":{"message":"…"},"status":400}`): its own message is what the board shows.
 */
function codexErrorText(message: unknown): string | null {
  const raw = text(message);
  if (!raw?.trimStart().startsWith("{")) return raw;
  try {
    return text(field(field(JSON.parse(raw), "error"), "message")) ?? raw;
  } catch {
    return raw;
  }
}

/**
 * Reads `codex exec --json` stdout: `thread.started` names the session, each completed `agent_message` item is the
 * agent speaking (the last is its answer), and `turn.failed` or a top-level `error` is why it stopped. With an output
 * schema the answer is the structured output, as JSON written to the strict form of the schema (strictSchema).
 */
export function parseCodexOutput(stdout: string, outputSchema?: object | null): AgentOutcome {
  let sessionId: string | null = null;
  let result: string | null = null;
  let failure: string | null = null;
  let completed = false;
  for (const line of stdout.split(/\r?\n/)) {
    const e = event(line);
    if (!e) continue;
    if (e.type === "thread.started") sessionId ??= codexSessionId(line);
    else if (e.type === "item.completed" && field(e.item, "type") === "agent_message") {
      result = text(field(e.item, "text")) ?? result;
    } else if (e.type === "turn.failed") {
      failure = codexErrorText(field(e.error, "message")) ?? "the turn failed";
    } else if (e.type === "error") failure ??= codexErrorText(e.message) ?? "Codex reported an error";
    else if (e.type === "turn.completed") completed = true;
  }
  let output: unknown;
  if (outputSchema && failure === null && completed) {
    output = structuredAnswer(result, outputSchema);
    if (output === undefined) failure = "its answer wasn't the JSON its output schema asks for";
  }
  const failed = failure !== null || !completed;
  return {
    ok: !failed,
    error: failed ? clip(failure ?? (stdout.trim() ? "Codex ended before its turn completed" : "no output")) : null,
    result,
    output,
    sessionId,
    costUsd: null,
    usage: codexRunUsage(stdout),
  };
}

/** The answer read as JSON and given back the original schema's shape (fromStrict), or undefined when it isn't JSON. */
function structuredAnswer(result: string | null, outputSchema: object): unknown {
  if (result === null) return undefined;
  try {
    return fromStrict(outputSchema, JSON.parse(result));
  } catch {
    return undefined;
  }
}

/** The thread id of a `thread.started` line. */
export function codexSessionId(line: string): string | null {
  const e = event(line);
  const id = e?.type === "thread.started" ? text(e.thread_id) : null;
  return id && UUID.test(id) ? id.toLowerCase() : null;
}

export const codexDriver: ArgvHeadlessDriver = {
  harness: "codex",
  command: "codex",
  label: "Codex",
  runTokenFromEnv: true,
  capabilities: HEADLESS_CAPABILITIES.codex,
  schemaFile: "strict",
  args: codexArgs,
  parse: parseCodexOutput,
  sessionIdOf: codexSessionId,
  ownMcpRefusal: codexOwnMcpRefusal,
  confinesReads: codexCanConfineReads,
  otherBoards: async ({ userHome, url }) => otherBoardNames(await codexConfigEntries(userHome), url),
};

// ── Copilot CLI ──────────────────────────────────────────────────────────

/** What a read-only Copilot run may run in the shell without asking: git commands that only read. */
const COPILOT_READ_ONLY_SHELL = ["git status", "git log", "git diff", "git show", "git rev-parse"].map(
  (cmd) => `shell(${cmd})`,
);

/**
 * Copilot CLI arguments. Its rules match a shell command by its first-level subcommand (`git push`, `gh pr merge`), so
 * it can refuse merging but not a force-push alone: the worktree's pre-push hook refuses those. Deny rules win over
 * allow rules. The prompt goes over stdin. It ignores `ownMcp` while Copilot isn't offered: when it is offered again,
 * a run that keeps the user's servers needs the board's own server by its name over theirs (`--additional-mcp-config`
 * with the config file, checked to replace a registration of the same name), or it reaches whatever board they set up.
 */
export function copilotArgs(input: AgentArgsInput): string[] {
  const edit = input.access === "edit";
  const allow = edit ? ["write", "shell", BRAND.id] : [...COPILOT_READ_ONLY_SHELL, BRAND.id];
  const deny = ["shell(gh pr merge)", ...(edit ? [] : ["write"])];
  return [
    "--output-format",
    "json",
    // Nobody is there to answer.
    "--no-ask-user",
    "--session-id",
    input.sessionId,
    ...allow.flatMap((rule) => ["--allow-tool", rule]),
    ...deny.flatMap((rule) => ["--deny-tool", rule]),
    ...(input.model ? ["--model", input.model] : []),
    ...(input.effort ? ["--reasoning-effort", input.effort] : []),
    ...(input.name ? ["--name", input.name] : []),
  ];
}

/**
 * Reads `--output-format json` stdout: the last `assistant.message` with text (or the summary of
 * `session.task_complete`) is the answer, `session.start` names the session, and `session.error` is why it stopped.
 */
export function parseCopilotOutput(stdout: string): AgentOutcome {
  let sessionId: string | null = null;
  let result: string | null = null;
  let failure: string | null = null;
  for (const line of stdout.split(/\r?\n/)) {
    const e = event(line);
    if (!e) {
      // The CLI prints a fatal error as text, e.g. "Error: Access denied by policy settings".
      const plain = line.trim();
      if (plain.startsWith("Error:")) failure ??= plain.slice("Error:".length).trim() || plain;
      continue;
    }
    if (e.type === "session.start") {
      const id = text(field(e.data, "sessionId"));
      if (id && UUID.test(id)) sessionId = id.toLowerCase();
    } else if (e.type === "assistant.message") result = text(field(e.data, "content")) ?? result;
    else if (e.type === "session.task_complete") result = text(field(e.data, "summary")) ?? result;
    else if (e.type === "session.error") failure = text(field(e.data, "message")) ?? "Copilot reported an error";
  }
  const failed = failure !== null || result === null;
  return {
    ok: !failed,
    error: failed ? clip(failure ?? "no result returned") : null,
    result,
    output: undefined,
    sessionId,
    costUsd: null,
    // Copilot's JSON output carries no token counts the board has seen (docs/features/token-usage.md).
    usage: [],
  };
}

export const copilotDriver: ArgvHeadlessDriver = {
  harness: "copilot-cli",
  command: "copilot",
  label: "Copilot CLI",
  capabilities: HEADLESS_CAPABILITIES["copilot-cli"],
  args: copilotArgs,
  parse: (stdout) => parseCopilotOutput(stdout),
};

// ── Antigravity ──────────────────────────────────────────────────────────

/**
 * Antigravity: every run over ACP (`agy acp`, acp/antigravity.ts), asking the board before each tool call, with its
 * folder and its answer served as run tools. An edit works in its worktree with the user's own setup, the board that
 * started it in place of their registration of it, and keeps a conversation the user can reopen.
 */
export const antigravityDriver: HeadlessDriver = {
  harness: "antigravity",
  command: "agy",
  label: "Antigravity",
  capabilities: HEADLESS_CAPABILITIES.antigravity,
  run: createAcpDriver({ ...antigravityAcpProfile, userMcpServers: antigravityAcpServers }),
  serves: { workspace: true, result: true },
};

// ── Choosing one ─────────────────────────────────────────────────────────

/** Null for a harness with no headless driver, which operations never resolve to (HEADLESS_HARNESSES). */
export const HEADLESS_DRIVERS: Record<AgentHarness, HeadlessDriver | null> = {
  "claude-code": claudeDriver,
  codex: codexDriver,
  "copilot-cli": copilotDriver,
  antigravity: antigravityDriver,
};

/** The driver of the provider an operation resolved to. Throws for a harness that has none. */
export const headlessDriverFor = (harness: AgentHarness): HeadlessDriver => {
  const driver = HEADLESS_DRIVERS[harness];
  if (!driver) throw new Error(`${AGENT_HARNESSES[harness].label} can't run headless yet`);
  return driver;
};

/**
 * Calls `run` with the driver's argv for `input`. A CLI that reads its output schema from a file (Codex) gets the
 * schema in strict form, in a folder of its own outside the run's working folder, removed once `run` settles.
 */
export async function withDriverArgs<T>(
  driver: Pick<ArgvHeadlessDriver, "args" | "schemaFile">,
  input: AgentArgsInput,
  run: (args: string[]) => Promise<T>,
): Promise<T> {
  if (!driver.schemaFile || !input.outputSchema) return run(driver.args(input));
  const dir = await mkdtemp(join(tmpdir(), `${BRAND.id}-schema-`));
  try {
    const outputSchemaPath = join(dir, "schema.json");
    await writeFile(outputSchemaPath, JSON.stringify(strictSchema(input.outputSchema)));
    return await run(driver.args({ ...input, outputSchemaPath }));
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
