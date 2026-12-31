import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BRAND, modelNamesItsEffort } from "@repo/contracts";
import { resolveExecutable } from "../agents/claudeCli.ts";
import { geminiHome } from "../agents/providers.ts";
import type { CallShape } from "../agents/runPolicy.ts";
import { mcpEntriesOf } from "../agents/providers.ts";
import { mcpServerKey, otherBoardNames } from "../agents/userMcp.ts";
import type { AcpHook, AcpPrepare, AcpProfile } from "./driver.ts";

// Antigravity over ACP (`agy acp`), checked on agy 1.5.21, 1.5.24 and 1.5.27
// (docs/features/sail.md#headless-drivers; the recorded sessions are
// integrations/fixtures/antigravity/acp-*.jsonl). Each run gets a `--gemini-dir` of its own. A
// read-only or no-tools run's is fresh, so none of the user's MCP servers, settings or conversations load; only their
// login is linked in, where agy keeps it in a file rather than the system keyring (linkLogin). An edit's links the
// user's own (prepareEdit), so their skills and servers load and the conversation is kept where `agy --conversation`
// finds it, but for their registration of the board, which the run's own takes the place of. Either way:
// - `{"toolPermission": "strict", "agentMode": ""}` in its settings: every file read and write, command and MCP call
//   asks the client first.
// - A `PreToolUse` hook in its `config/hooks.json`, matching every tool, that asks the board about the call before it
//   is made: a call it refuses fails with the reason and the turn carries on (a refused permission request ends the
//   turn), and it is the only way to turn off the tools that never ask (search_web, schedule, send_message,
//   ask_question, the subagent tools; an edit keeps search_web and the subagents, EDIT_OFF_TOOLS). What it lets through
//   still asks, and the board's answer is the boundary. agy lets a call through when the hook exits 0 and prints
//   nothing, so the hook is checked before the run starts.

/** How agy says its PreToolUse hook refused a call, in the call's failed update. */
const HOOK_REFUSAL = /tool call denied by pre-tool hook/;

/** How agy says the hook itself failed (exit code, timeout, output that isn't JSON); fixture acp-hook-failures.jsonl. */
const HOOK_BROKEN = /JSON hook "[^"]*" failed: .*|failed to unmarshal result from hook .*/;

/** A tool call update's output as text: its rawOutput when that is a string, else its content's text. */
function updateText(update: unknown): string {
  const u = (update ?? {}) as { rawOutput?: unknown; content?: Array<{ content?: { text?: unknown } }> };
  if (typeof u.rawOutput === "string") return u.rawOutput;
  return (Array.isArray(u.content) ? u.content : [])
    .map((c) => (typeof c?.content?.text === "string" ? c.content.text : ""))
    .join("\n");
}

/** agy's MCP tool names: `mcp_<server>_<tool>`. */
const agyMcpToolName = (server: string, tool: string) => `mcp_${server}_${tool}`;

/**
 * How agy's tools carry what the policy reads: `read_file` names its file in `Path`, `run_command` its command line in
 * `CommandLine`, and `call_mcp_tool` calls a tool of a server agy loaded lazily by `ServerName` and `ToolName`: the
 * user's own in an edit (fixture acp-edit-default-permissions.jsonl), and from 1.5.27 any server of session/new that
 * sessionMeta doesn't name (acp-run-tools-lazy.jsonl).
 */
export const AGY_CALLS: CallShape = {
  readTools: { read_file: "Path" },
  commandTools: { run_command: "CommandLine" },
  mcpProxy: { tool: "call_mcp_tool", server: "ServerName", name: "ToolName", toolName: agyMcpToolName },
  isMcpTool: (tool) => tool.startsWith("mcp_"),
};

/**
 * agy's tools an edit run turns off, which never ask for permission (so only the hook stops them): `schedule` holds the
 * turn open until its timer fires (a recurring one, for good), `send_message` can post into any of the user's other
 * conversations (the run shares their conversations folder), and `ask_question` ends the turn with nobody to answer.
 * `search_web` and the subagent tools stay, as a Claude Code edit run's WebSearch and Task do: a subagent's calls ask on
 * its parent's session.
 */
const EDIT_OFF_TOOLS: Record<string, string> = {
  schedule: "timers are turned off in this run, which ends when your turn does",
  send_message: "messages to other conversations are turned off in this run",
  ask_question: "nobody is there to answer a question in this run: decide for yourself, and say what you assumed",
};

/**
 * The folder under `~/.gemini/antigravity-cli` whose `settings.json` an edit run reads (`--cli_dir_name`), so it asks
 * before every call whatever the user's own settings say. One folder for every run: they all write the same settings.
 */
export const EDIT_CLI_DIR = `${BRAND.id}-headless`;

/** The settings that make agy ask the client before every file read and write, command and MCP call. */
const STRICT_SETTINGS = JSON.stringify({ toolPermission: "strict", agentMode: "" });

/** How long agy waits for the hook, in seconds, and curl for the board, a little less. */
const HOOK_TIMEOUT_S = 10;

/** Characters a shell (sh or cmd) would still read inside double quotes. */
const UNQUOTABLE = /["$`%!\r\n]/;

/**
 * The hook's command line: curl posts the call agy gives it on stdin to the board, which answers by the run's policy
 * (mcp/runTools.ts, RUN_HOOK_PATH): nothing, to let it go on to its permission request, or a deny decision with the
 * reason. Not a script on the server's own runtime: in the desktop app that is Electron's binary, which runs no script.
 * curl fails on an error status (`-f`), so a hook the board won't answer fails the call. Quoted for sh and cmd alike.
 */
export function hookCommand(curl: string, hook: AcpHook): string {
  const parts = [curl, hook.url, hook.token];
  if (parts.some((p) => UNQUOTABLE.test(p))) throw new Error("its hook's command line can't quote the path to curl");
  return [
    `"${curl}" -sS -f --max-time ${HOOK_TIMEOUT_S - 2} -X POST`,
    `-H "Authorization: Bearer ${hook.token}" -H "Content-Type: application/json"`,
    `--data-binary @- "${hook.url}"`,
  ].join(" ");
}

/**
 * Runs the hook's command once, as agy would (through a shell, the call on stdin), with a call it must refuse: the run
 * starts only when it prints a deny decision. A hook that exits 0 and prints nothing lets every call through, so one
 * that can't reach the board, or doesn't run at all, must not get as far as a session.
 */
export async function checkHook(command: string): Promise<void> {
  const input = JSON.stringify({
    hookEventName: "PreToolUse",
    // A call every run refuses: an edit allows search_web, but turns schedule off.
    toolCall: { id: "check", name: "schedule", args: {} },
  });
  const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolve) => {
      const child = spawn(command, { shell: true, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      let out = "";
      let err = "";
      const timer = setTimeout(() => child.kill(), HOOK_TIMEOUT_S * 1000);
      child.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
      child.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
      child.on("error", (error) => {
        clearTimeout(timer);
        resolve({ code: null, stdout: out, stderr: error.message });
      });
      child.on("close", (exit) => {
        clearTimeout(timer);
        resolve({ code: exit, stdout: out, stderr: err });
      });
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    },
  );
  let decision: unknown;
  try {
    decision = (JSON.parse(stdout) as { decision?: unknown }).decision;
  } catch {
    decision = undefined;
  }
  if (decision === "deny") return;
  const said = stderr.trim().split(/\r?\n/).slice(-2).join(" ").slice(0, 200);
  throw new Error(
    code !== 0
      ? `its lockdown hook failed its check (exit ${code ?? "?"}${said ? `: ${said}` : ""})`
      : "its lockdown hook let through a call it must refuse (schedule)",
  );
}

/** agy names its thinking levels low to xhigh; the board's `max` is its highest. */
const THOUGHT_LEVEL: Record<string, string> = {
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "xhigh",
};

/** The hook's entry in `config/hooks.json`, under the board's own key. */
const hookEntry = (command: string) => ({
  [`${BRAND.id}-lockdown`]: {
    PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command, timeout: HOOK_TIMEOUT_S }] }],
  },
});

/** The hook's command line, checked to refuse what it must before the run starts. */
async function checkedHookCommand(hook: AcpHook | null): Promise<string> {
  // The board answers the hook by the policy it was minted with; without one, the run doesn't start.
  if (!hook) throw new Error("Antigravity's lockdown hook has nowhere to ask");
  const curl = resolveExecutable("curl");
  if (!curl) throw new Error("Antigravity's lockdown hook needs curl, which isn't on PATH");
  const command = hookCommand(curl, hook);
  await checkHook(command).catch((error: unknown) => {
    throw new Error(`Antigravity didn't start: ${(error as Error).message}`, { cause: error });
  });
  return command;
}

/** A link at `link` to `target`; on Windows a junction for a folder and a copy for a file (a file link needs rights). */
async function linkTo(target: string, link: string): Promise<void> {
  if (process.platform !== "win32") return symlink(target, link);
  return (await stat(target)).isDirectory() ? symlink(target, link, "junction") : copyFile(target, link);
}

/**
 * Where agy keeps its login, under `antigravity-cli`, when it uses files rather than a system keyring: one file, or on
 * some installs `-unified` and an empty `-unified-session`, without which it doesn't take the token beside it
 * (docs/features/sail.md#the-acp-driver).
 */
const LOGIN_FILES = [
  "antigravity-oauth-token",
  "antigravity-oauth-token-unified",
  "antigravity-oauth-token-unified-session",
];

/**
 * Links each login file the user has into a run's own `antigravity-cli`; with a keyring there may be none, and agy finds
 * the login itself. Links, so the token isn't left in a second place (agy puts a file of its own there if it refreshes
 * it: seen with the single file, assumed of the unified ones). The run can't read them: the policy resolves links, and
 * neither end is in the run's folders.
 */
async function linkLogin(userHome: string | undefined, cliDir: string): Promise<void> {
  if (!userHome) return;
  for (const file of LOGIN_FILES) {
    const login = join(geminiHome(userHome), "antigravity-cli", file);
    try {
      await stat(login);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    await linkTo(login, join(cliDir, file));
  }
}

/** A JSON file's object, or null when it is missing; throws, naming the file, when it isn't a JSON object. */
async function readJsonObject(path: string): Promise<Record<string, unknown> | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (!text.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Antigravity's ${path} isn't a JSON object, so an edit run can't start from it`);
  }
  return parsed as Record<string, unknown>;
}

/**
 * Writes a file every edit run reads, as agy starts: left alone when it already says this (the usual case), else
 * written beside it and renamed over it, so a run starting meanwhile never reads it half written and falls back to
 * agy's default settings, where a write asks nothing.
 */
async function writeShared(path: string, content: string): Promise<void> {
  const current = await readFile(path, "utf8").catch(() => null);
  if (current === content) return;
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content);
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

/**
 * An edit run's gemini dir (fixture acp-edit-own-gemini-dir.jsonl): every entry of the user's `~/.gemini` linked
 * (`antigravity-cli`, where agy keeps its login, conversations and tool cache, so `agy --conversation <id>` reopens the
 * run's), and a `config/` of its own that links each of theirs (skills, plugins, …) but two:
 * - `mcp_config.json`: a copy without their entry for the board, when the run has the board's own (`ownBoard`): agy
 *   prefers a config entry over session/new's of the same name (acp-edit-user-entry-wins.jsonl), and loads every
 *   other server lazily, behind `call_mcp_tool`. Their other entries for a board go too (otherBoardNames).
 * - `hooks.json`: the board's hook first, then theirs.
 * Its settings are `~/.gemini/antigravity-cli/<EDIT_CLI_DIR>/settings.json`, which `--cli_dir_name` points agy at
 * (acp-edit-cli-dir-strict.jsonl): the only thing the board writes under the user's `~/.gemini`.
 */
async function prepareEdit(run: AcpPrepare, command: string): Promise<void> {
  if (!run.userHome) throw new Error("Antigravity's edit run can't find your home folder to start from");
  const home = geminiHome(run.userHome);
  const cli = join(home, "antigravity-cli");
  await mkdir(join(cli, EDIT_CLI_DIR), { recursive: true });
  await writeShared(join(cli, EDIT_CLI_DIR, "settings.json"), STRICT_SETTINGS);
  for (const entry of await readdir(home)) {
    if (entry !== "config") await linkTo(join(home, entry), join(run.configDir, entry));
  }
  const config = join(home, "config");
  const ownConfig = join(run.configDir, "config");
  await mkdir(ownConfig, { recursive: true });
  const theirs = await readdir(config).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [] as string[];
    throw error;
  });
  for (const entry of theirs) {
    if (entry === "hooks.json" || (entry === "mcp_config.json" && run.ownBoard)) continue;
    await linkTo(join(config, entry), join(ownConfig, entry));
  }
  if (run.ownBoard) {
    const mcp = await readJsonObject(join(config, "mcp_config.json"));
    if (mcp) {
      const servers = mcp.mcpServers && typeof mcp.mcpServers === "object" ? mcp.mcpServers : {};
      const boards = new Set(otherBoardNames(mcpEntriesOf(mcp), run.ownBoard));
      const others = Object.fromEntries(
        Object.entries(servers).filter(([name]) => mcpServerKey(name) !== BRAND.id && !boards.has(name)),
      );
      await writeFile(join(ownConfig, "mcp_config.json"), JSON.stringify({ ...mcp, mcpServers: others }));
    }
  }
  const hooks = (await readJsonObject(join(config, "hooks.json"))) ?? {};
  await writeFile(join(ownConfig, "hooks.json"), JSON.stringify({ ...hookEntry(command), ...hooks }));
}

export const antigravityAcpProfile: AcpProfile = {
  harness: "antigravity",
  command: "agy",
  label: "Antigravity",
  args: (configDir, access) => [
    "acp",
    "--gemini-dir",
    configDir,
    ...(access === "edit" ? ["--cli_dir_name", EDIT_CLI_DIR] : []),
  ],
  calls: AGY_CALLS,
  lockdownHook: true,
  edit: { offTools: EDIT_OFF_TOOLS },
  async prepare(run) {
    const command = await checkedHookCommand(run.hook);
    if (run.access === "edit") return prepareEdit(run, command);
    const cli = join(run.configDir, "antigravity-cli");
    await mkdir(cli, { recursive: true });
    await writeFile(join(cli, "settings.json"), STRICT_SETTINGS);
    await linkLogin(run.userHome, cli);
    await mkdir(join(run.configDir, "config"), { recursive: true });
    await writeFile(join(run.configDir, "config", "hooks.json"), JSON.stringify(hookEntry(command)));
  },
  mcpToolName: agyMcpToolName,
  // agy adds the tool's name to ACP's toolCall (`name`, beside its free-text `title`).
  toolNameOf: (toolCall) => {
    const name = toolCall && typeof toolCall === "object" ? (toolCall as { name?: unknown }).name : undefined;
    return typeof name === "string" && name ? name : null;
  },
  hookRefused: (update) => HOOK_REFUSAL.test(updateText(update)),
  hookBroken: (update) => HOOK_BROKEN.exec(updateText(update))?.[0]?.trim().slice(0, 200) ?? null,
  // From 1.5.27 agy loads a client's servers lazily, behind `call_mcp_tool`, unless they are named here (fixtures
  // acp-run-tools-eager.jsonl and acp-run-tools-lazy.jsonl); up to 1.5.24 it loaded them all at once.
  sessionMeta: (instructions, servers) => ({
    antigravity: {
      systemPrompt: { append: instructions },
      ...(servers.length > 0 ? { eagerMcpServers: [...servers] } : {}),
    },
  }),
  modelRequests(model, effort) {
    const out: Array<{ method: string; params: Record<string, unknown> }> = [];
    if (model) out.push({ method: "session/set_model", params: { modelId: model } });
    const level = effort ? THOUGHT_LEVEL[effort] : undefined;
    if (level && !modelNamesItsEffort("antigravity", model)) {
      out.push({
        method: "session/set_config_option",
        params: { configId: "thought_level", value: level },
      });
    }
    return out;
  },
  // agy reports a turn it couldn't run (a tool whose schema it can't read, say) as the reply, then ends the turn.
  // Only a reply that opens with agy's marker: a reply that quotes it (from a file it read) is no failure.
  failureIn: (text) => /^\s*\u26a0 agent executor error:\s*([\s\S]+)/.exec(text)?.[1]?.trim() ?? null,
};
