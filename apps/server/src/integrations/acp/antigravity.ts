import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BRAND, modelNamesItsEffort } from "@repo/contracts";
import { resolveExecutable } from "../claudeCli.ts";
import type { AcpHook, AcpProfile } from "./driver.ts";

// Antigravity over ACP (`agy acp`), checked on agy 1.5.21 (docs/features/autopilot.md#headless-drivers; the recorded
// sessions are integrations/fixtures/antigravity/acp-*.jsonl). Each run gets a `--gemini-dir` of its own, so none of the
// user's MCP servers, settings or conversations load (the login still works from an empty one), with:
// - `{"toolPermission": "strict", "agentMode": ""}` in its `antigravity-cli/settings.json`: every file read and write,
//   command and MCP call asks the client first.
// - A `PreToolUse` hook in its `config/hooks.json`, matching every tool, that asks the board about the call before it
//   is made: a call it refuses fails with the reason and the turn carries on (a refused permission request ends the
//   turn), and it is the only way to turn off the tools that never ask (search_web, schedule, send_message,
//   ask_question, the subagent tools). What it lets through still asks, and the board's answer is the boundary. agy
//   lets a call through when the hook exits 0 and prints nothing, so the hook is checked before the run starts.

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
    toolCall: { id: "check", name: "search_web", args: {} },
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
      : "its lockdown hook let through a call it must refuse (search_web)",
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

export const antigravityAcpProfile: AcpProfile = {
  harness: "antigravity",
  command: "agy",
  label: "Antigravity",
  args: (configDir) => ["acp", "--gemini-dir", configDir],
  lockdownHook: { readTools: READ_TOOLS },
  async prepare(configDir, _policy, hook) {
    // The board answers the hook by the policy it was minted with; without one, the run doesn't start.
    if (!hook) throw new Error("Antigravity's lockdown hook has nowhere to ask");
    const curl = resolveExecutable("curl");
    if (!curl) throw new Error("Antigravity's lockdown hook needs curl, which isn't on PATH");
    const command = hookCommand(curl, hook);
    await checkHook(command).catch((error: unknown) => {
      throw new Error(`Antigravity didn't start: ${(error as Error).message}`, { cause: error });
    });
    await mkdir(join(configDir, "antigravity-cli"), { recursive: true });
    await writeFile(
      join(configDir, "antigravity-cli", "settings.json"),
      JSON.stringify({ toolPermission: "strict", agentMode: "" }),
    );
    await mkdir(join(configDir, "config"), { recursive: true });
    await writeFile(
      join(configDir, "config", "hooks.json"),
      JSON.stringify({
        [`${BRAND.id}-lockdown`]: {
          PreToolUse: [
            {
              matcher: "*",
              hooks: [{ type: "command", command, timeout: HOOK_TIMEOUT_S }],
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
};
