import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BRAND, modelNamesItsEffort } from "@repo/contracts";
import type { RunPolicy } from "../runPolicy.ts";
import type { AcpProfile } from "./driver.ts";

// Antigravity over ACP (`agy acp`), checked on agy 1.5.21 (docs/features/autopilot.md#headless-drivers; the recorded
// sessions are integrations/fixtures/antigravity/acp-*.jsonl). Each run gets a `--gemini-dir` of its own, so none of the
// user's MCP servers, settings or conversations load (the login still works from an empty one), with:
// - `{"toolPermission": "strict", "agentMode": ""}` in its `antigravity-cli/settings.json`: every file read and write,
//   command and MCP call asks the client first.
// - A `PreToolUse` hook in its `config/hooks.json`, matching every tool, that applies the run's policy before the call:
//   a call it refuses fails with the reason and the turn carries on (a refused permission request ends the turn), and
//   it is the only way to turn off the tools that never ask (search_web, schedule, send_message, ask_question, the
//   subagent tools). What it lets through still asks, and the board's answer is the boundary.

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

/** agy's tools that read one file, and the argument naming it. */
const READ_TOOLS: Record<string, string> = { read_file: "Path" };

/**
 * The hook: a Node script agy runs before each tool call with the call as JSON on stdin. It prints nothing to let the
 * call go on to its permission request, and a deny decision with the reason otherwise. The same rules as judge(),
 * with paths resolved the same way.
 */
export function hookScript(policy: RunPolicy): string {
  const rules = {
    roots: policy.readRoots,
    tools: policy.tools,
    readTools: READ_TOOLS,
  };
  return `// Written by ${BRAND.name} for one headless run; removed with it.
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
const RULES = ${JSON.stringify(rules)};
const real = (p) => { const a = resolve(p); try { return realpathSync.native(a); } catch { const d = dirname(a); return d === a ? a : join(real(d), basename(a)); } };
const inside = (root, p) => { const r = relative(root, p); return r === "" || (!r.startsWith("..") && !isAbsolute(r)); };
const named = (name) => RULES.tools.some((t) => (t.endsWith("*") ? name.startsWith(t.slice(0, -1)) : t === name));
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  let call = {};
  try { call = JSON.parse(input).toolCall ?? {}; } catch {}
  const name = typeof call.name === "string" ? call.name : "";
  let reason = null;
  if (named(name)) reason = null;
  else if (Object.hasOwn(RULES.readTools, name)) {
    const path = call.args?.[RULES.readTools[name]];
    if (RULES.roots.length === 0) reason = "this run reads no files";
    else if (typeof path !== "string" || !isAbsolute(path)) reason = "give the file's absolute path";
    else if (!RULES.roots.some((root) => inside(root, real(path)))) reason = path + " is outside the folders this run may read";
  } else reason = (name || "this tool") + " is turned off in this run";
  if (reason) process.stdout.write(JSON.stringify({ decision: "deny", reason: "Refused: " + reason + "." }));
});
`;
}

/** A command line that runs `script` with this server's own Node, quoted for sh and cmd alike. */
const nodeCommand = (script: string): string => `"${process.execPath}" "${script}"`;

/** agy names its thinking levels low to xhigh; the board's `max` is its highest. */
const THOUGHT_LEVEL: Record<string, string> = {
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "xhigh",
};

export const antigravityAcpProfile: AcpProfile = {
  harness: "antigravity",
  command: "agy",
  label: "Antigravity",
  args: (configDir) => ["acp", "--gemini-dir", configDir],
  async prepare(configDir, policy) {
    await mkdir(join(configDir, "antigravity-cli"), { recursive: true });
    await writeFile(
      join(configDir, "antigravity-cli", "settings.json"),
      JSON.stringify({ toolPermission: "strict", agentMode: "" }),
    );
    const script = join(configDir, `${BRAND.id}-hook.mjs`);
    await writeFile(script, hookScript(policy));
    await mkdir(join(configDir, "config"), { recursive: true });
    await writeFile(
      join(configDir, "config", "hooks.json"),
      JSON.stringify({
        [`${BRAND.id}-lockdown`]: {
          PreToolUse: [
            {
              matcher: "*",
              hooks: [{ type: "command", command: nodeCommand(script), timeout: 10 }],
            },
          ],
        },
      }),
    );
  },
  mcpToolName: (server, tool) => `mcp_${server}_${tool}`,
  // agy adds the tool's name to ACP's toolCall (`name`, beside its free-text `title`).
  toolNameOf: (toolCall) => {
    const name = toolCall && typeof toolCall === "object" ? (toolCall as { name?: unknown }).name : undefined;
    return typeof name === "string" && name ? name : null;
  },
  hookRefused: (update) => HOOK_REFUSAL.test(updateText(update)),
  hookBroken: (update) => HOOK_BROKEN.exec(updateText(update))?.[0]?.trim().slice(0, 200) ?? null,
  sessionMeta: (instructions) => ({
    antigravity: { systemPrompt: { append: instructions } },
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
  failureIn: (text) => /^\s*⚠ agent executor error:\s*([\s\S]+)/.exec(text)?.[1]?.trim() ?? null,
  // In the desktop app the server runs inside Electron, whose binary runs the hook script as Node only with this set.
  env: (): Record<string, string> => (process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
};
