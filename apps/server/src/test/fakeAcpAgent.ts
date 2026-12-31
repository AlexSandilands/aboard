import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { BRAND } from "@repo/contracts";
import type { AppContext } from "../app.ts";
import type { RunToolsMinter } from "../integrations/agents/headlessExecutor.ts";
import { registerRunMcp, RUN_TOOLS_PATH } from "../mcp/runTools.ts";
import { createRunTokens, type RunTokens } from "../mcp/runTokens.ts";
import { removeFolder } from "./removeFolder.ts";

// A fake Agent Client Protocol agent for tests (noRealClis forbids the real `agy`): a Node script that speaks ACP on
// stdio the way agy 1.5.21 does in integrations/fixtures/antigravity/acp-*.jsonl, driven by a plan in its environment
// (FAKE_ACP_PLAN). Each turn's actions ask the client's permission, call the run's MCP server over HTTP as agy would,
// run the PreToolUse hook the profile wrote, speak, exit or hang. What it saw goes to FAKE_ACP_LOG, one JSON per line.

/** Stands for the run's own `--gemini-dir` in a plan's paths, which are fixed before that folder exists. */
export const FAKE_GEMINI_DIR = "<gemini-dir>";

/** One thing the fake agent does in a turn. A path may start with FAKE_GEMINI_DIR. */
export type FakeAcpAction =
  | { say: string }
  /** A permission request for a tool call, as agy sends one (`rawInput`: a command's `CommandLine`, say). */
  | { ask: { name: string; kind: string; path?: string; rawInput?: Record<string, unknown> } }
  /**
   * A tool call on the run's MCP server (the one session/new named), with the run's own headers. `proxied`: as agy
   * 1.5.27 calls a server it loaded lazily, through `call_mcp_tool`, the hook, the permission request and the updates
   * included (fixture acp-run-tools-lazy.jsonl).
   */
  | { mcp: { tool: string; args: Record<string, unknown>; proxied?: boolean } }
  /** The hook in <gemini-dir>/config/hooks.json, run with a PreToolUse input for this call. */
  | { hook: { name: string; args: Record<string, unknown> } }
  /** A `session/update` as agy sends one (a tool call's status, say), sent as given. */
  | { update: Record<string, unknown> }
  /** Signs in again as agy does when its access token has expired: a file of its own replaces the login `file`. */
  | { refreshLogin: { file: string; token: string } }
  | { exit: number }
  | { hang: true };

export interface FakeAcpPlan {
  /** Exit at once with this code, before answering anything. */
  exitAtStart?: number;
  /** set_model with this id fails as agy's does ("Unknown model ID"). */
  badModel?: string;
  /** One list of actions per session/prompt; a prompt past the last gets an empty turn. */
  turns: FakeAcpAction[][];
  /** How each turn ends; end_turn by default. */
  stopReasons?: string[];
  /** What each turn's result reports using, as agy's `usage` (fixture acp-usage-two-turns.jsonl); none when unset. */
  usage?: Array<Record<string, number> | null>;
  /** session/new's `models.currentModelId`, as agy reports the model a session starts on. */
  currentModelId?: string;
  /** Written when the agent starts, for a test that waits for it. */
  readyFile?: string;
}

export const FAKE_SESSION_ID = "0f7c3746-5644-46b3-a2c8-4bd990393950";

const SCRIPT = `#!/usr/bin/env node
import { appendFileSync, existsSync, lstatSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const startDir = process.argv[process.argv.indexOf("--gemini-dir") + 1];
const plan = JSON.parse(process.env.FAKE_ACP_PLAN ?? '{"turns":[]}', (_, v) => typeof v === "string" ? v.replace("${FAKE_GEMINI_DIR}", () => startDir) : v);
const logFile = process.env.FAKE_ACP_LOG;
const log = (entry) => { if (logFile) appendFileSync(logFile, JSON.stringify(entry) + "\\n"); };
// What the gemini dir holds as the agent starts: each entry, and whether it is a link, and the config it would read.
const links = (dir) => existsSync(dir) ? Object.fromEntries(readdirSync(dir).map((e) => [e, lstatSync(dir + "/" + e).isSymbolicLink()])) : {};
const readJson = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };
log({ event: "start", argv: process.argv.slice(2), cwd: process.cwd(), geminiDir: { entries: links(startDir), config: links(startDir + "/config"), cli: links(startDir + "/antigravity-cli"), mcpConfig: readJson(startDir + "/config/mcp_config.json"), hooks: readJson(startDir + "/config/hooks.json") } });
if (plan.readyFile) writeFileSync(plan.readyFile, "ready");
if (plan.exitAtStart !== undefined) { process.stderr.write("fatal: fake agent told to exit\\n"); process.exit(plan.exitAtStart); }
const geminiDir = process.argv[process.argv.indexOf("--gemini-dir") + 1];
const sessionId = "${FAKE_SESSION_ID}";
let server = null, turn = 0, nextId = 1;
const waiting = new Map();
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
const update = (u) => send({ method: "session/update", params: { sessionId, update: u } });
const ask = (toolCall) => new Promise((resolve) => { const id = String(nextId++); waiting.set(id, resolve); send({ id, method: "session/request_permission", params: { sessionId, toolCall, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } }); });
async function mcp(tool, args) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  for (const h of server.headers) headers[h.name.toLowerCase()] = h.value;
  const res = await fetch(server.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }) });
  const body = await res.json().catch(() => null);
  const result = body?.result;
  return { status: res.status, isError: Boolean(result?.isError ?? body?.error), text: result?.content?.map((c) => c.text).join("\\n") ?? body?.error?.message ?? "" };
}
function hook(name, args) {
  const hooks = JSON.parse(readFileSync(geminiDir + "/config/hooks.json", "utf8"));
  const entry = Object.values(hooks)[0].PreToolUse[0];
  const input = JSON.stringify({ hookEventName: "PreToolUse", cwd: process.cwd(), toolCall: { id: "call_1", name, args } });
  const out = spawnSync(entry.hooks[0].command, { shell: true, input, encoding: "utf8" });
  const text = out.stdout.trim();
  return text ? JSON.parse(text) : null;
}
async function runTurn(actions) {
  for (const a of actions) {
    if ("say" in a) update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: a.say } });
    else if ("ask" in a) {
      const toolCall = { toolCallId: "call_" + nextId, name: a.ask.name, kind: a.ask.kind, title: a.ask.name, status: "pending", ...(a.ask.path ? { locations: [{ path: a.ask.path }], rawInput: { Path: a.ask.path } } : { rawInput: a.ask.rawInput ?? {} }) };
      const answer = await ask(toolCall);
      const allowed = answer?.outcome?.optionId === "allow";
      log({ event: "permission", name: a.ask.name, path: a.ask.path ?? null, allowed });
      // agy ends its turn when a call is refused (fixture acp-permission-deny-ends-turn.jsonl).
      if (!allowed) return "end_turn";
    } else if ("mcp" in a) {
      const proxied = a.mcp.proxied === true;
      const toolName = proxied ? "call_mcp_tool" : "mcp_" + server.name + "_" + a.mcp.tool;
      const rawInput = proxied ? { ServerName: server.name, ToolName: a.mcp.tool, Arguments: a.mcp.args } : a.mcp.args;
      const call = { toolCallId: "call_" + nextId, name: toolName, kind: proxied ? "execute" : "other", title: "Run " + toolName, rawInput };
      if (proxied) {
        const decision = hook(toolName, rawInput);
        log({ event: "hook", name: toolName, decision });
        // A call the hook refuses fails, and the turn carries on.
        if (decision?.decision === "deny") { update({ sessionUpdate: "tool_call_update", ...call, status: "failed", rawOutput: "tool call denied by pre-tool hook: " + decision.reason }); continue; }
      }
      const answer = await ask({ ...call, status: "pending" });
      if (answer?.outcome?.optionId !== "allow") { log({ event: "permission", name: toolName, allowed: false }); return "end_turn"; }
      log({ event: "mcp", tool: a.mcp.tool, ...(await mcp(a.mcp.tool, a.mcp.args)) });
      if (proxied) update({ sessionUpdate: "tool_call_update", ...call, status: "completed" });
    } else if ("hook" in a) log({ event: "hook", name: a.hook.name, decision: hook(a.hook.name, a.hook.args) });
    else if ("update" in a) update(a.update);
    else if ("refreshLogin" in a) {
      const login = startDir + "/antigravity-cli/" + a.refreshLogin.file;
      const before = readFileSync(login, "utf8");
      writeFileSync(login + ".tmp", a.refreshLogin.token);
      renameSync(login + ".tmp", login);
      log({ event: "login", before, after: readFileSync(login, "utf8"), linked: lstatSync(login).isSymbolicLink() });
    }
    else if ("exit" in a) process.exit(a.exit);
    else if ("hang" in a) return new Promise(() => {});
  }
  return null;
}
let buf = "";
process.stdin.on("data", async (d) => {
  buf += d;
  let n;
  while ((n = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, n); buf = buf.slice(n + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === undefined) { const w = waiting.get(String(m.id)); waiting.delete(String(m.id)); w?.(m.result); continue; }
    log({ event: "request", method: m.method, params: m.params });
    if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, _meta: { antigravity: { systemPrompt: { append: true } } } }, agentInfo: { name: "Fake ACP agent", version: "0" } } });
    else if (m.method === "session/new") { server = m.params.mcpServers[0] ?? null; send({ id: m.id, result: { sessionId, ...(plan.currentModelId ? { models: { currentModelId: plan.currentModelId } } : {}) } }); }
    else if (m.method === "session/set_model") {
      if (m.params.modelId === plan.badModel) send({ id: m.id, error: { code: -32602, message: "Unknown model ID" } });
      else send({ id: m.id, result: {} });
    } else if (m.method === "session/set_config_option") send({ id: m.id, result: { configOptions: [] } });
    else if (m.method === "session/prompt") {
      const i = turn++;
      const stop = (await runTurn(plan.turns[i] ?? [])) ?? plan.stopReasons?.[i] ?? "end_turn";
      const usage = plan.usage?.[i];
      send({ id: m.id, result: { stopReason: stop, ...(usage ? { usage } : {}) } });
    } else send({ id: m.id, error: { code: -32601, message: "Method not found" } });
  }
});
`;

/** Writes the fake agent to a temp folder; returns its path (a shim on Windows) and a cleanup. */
export function writeFakeAcpAgent(): { cli: string; dir: string; cleanup: () => Promise<void> } {
  const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-fake-acp-`));
  const script = join(dir, "fake-agy.mjs");
  writeFileSync(script, SCRIPT);
  let cli = script;
  if (process.platform === "win32") {
    cli = join(dir, "fake-agy.cmd");
    writeFileSync(cli, `@"${process.execPath}" "%~dp0fake-agy.mjs" %*\r\n`);
  } else chmodSync(script, 0o755);
  return { cli, dir, cleanup: () => removeFolder(dir) };
}

/** The environment that gives the fake agent its plan and log file. */
export const fakeAcpEnv = (plan: FakeAcpPlan, logFile: string): Record<string, string> => ({
  FAKE_ACP_PLAN: JSON.stringify(plan),
  FAKE_ACP_LOG: logFile,
});

/**
 * A real `/mcp/run` endpoint on a free local port, serving the slices that need no board (the workspace and result
 * slices, and a PR slice on no host), with a minter the executor can use.
 */
export async function startRunToolsServer(): Promise<{
  minter: RunToolsMinter;
  tokens: RunTokens;
  close: () => Promise<void>;
}> {
  const tokens = createRunTokens();
  const app = new Hono();
  const ctx = {
    config: { role: "cortex" },
    integrations: { runTools: { tokens, gitHost: () => null } },
  } as unknown as AppContext;
  registerRunMcp(app, ctx);
  const { port, close } = await new Promise<{ port: number; close: () => Promise<void> }>((resolve) => {
    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) =>
      resolve({ port: info.port, close: () => new Promise((done) => server.close(() => done())) }),
    );
  });
  const url = `http://127.0.0.1:${port}${RUN_TOOLS_PATH}`;
  return {
    tokens,
    minter: { mint: (runId, scope, ttlMs) => ({ url, ...tokens.mint(runId, scope, ttlMs) }) },
    close,
  };
}
