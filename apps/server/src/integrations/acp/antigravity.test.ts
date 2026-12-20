import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hookVerdict, runPolicy } from "../agents/runPolicy.ts";
import { antigravityAcpProfile } from "./antigravity.ts";
import { judgeCall } from "./driver.ts";

// What the profile reads from agy's own updates, against sessions recorded on agy 1.5.21 and (the run tools) 1.5.27.

const FIXTURES = join(import.meta.dirname, "..", "fixtures", "antigravity");

interface RecordedCall {
  name: string;
  status?: string;
  sessionUpdate?: string;
  rawInput: Record<string, unknown>;
}

type Recorded = { msg?: { params?: { update?: RecordedCall; toolCall?: RecordedCall } & Record<string, unknown> } };

const recorded = (file: string): Recorded[] =>
  readFileSync(join(FIXTURES, file), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Recorded);

/** The failed tool call updates of a recorded session. */
const failedUpdates = (file: string): unknown[] =>
  recorded(file).flatMap((l) => (l.msg?.params?.update?.status === "failed" ? [l.msg.params.update] : []));

describe("Antigravity's ACP profile", () => {
  it("knows a call its hook refused from a hook that couldn't run", () => {
    const refused = failedUpdates("acp-allowlist-hook.jsonl");
    expect(refused.length).toBeGreaterThan(5);
    for (const update of refused) {
      expect(antigravityAcpProfile.hookRefused!(update)).toBe(true);
      expect(antigravityAcpProfile.hookBroken!(update)).toBeNull();
    }
    const broken = failedUpdates("acp-hook-failures.jsonl");
    expect(broken.map((u) => antigravityAcpProfile.hookBroken!(u))).toEqual([
      expect.stringContaining("failed: command failed: exit status 1"),
      expect.stringContaining("failed: command failed: signal: killed"),
      expect.stringContaining("failed to unmarshal result from hook"),
    ]);
    for (const update of broken) expect(antigravityAcpProfile.hookRefused!(update)).toBe(false);
  });

  it("names a tool by agy's own field only", () => {
    expect(antigravityAcpProfile.toolNameOf({ name: "read_file", title: "File a.txt" })).toBe("read_file");
    expect(antigravityAcpProfile.toolNameOf({ title: "mcp_aboard-run_x" })).toBeNull();
  });

  describe("the run's tools on agy 1.5.27", () => {
    const RUN = "mcp_aboard-run_";
    const readOnly = runPolicy({ access: "read-only", cwd: "/work/repo", readDirs: [], tools: [`${RUN}*`] });
    const none = runPolicy({ access: "none", cwd: "/work/repo", readDirs: [], tools: [`${RUN}submit_result`] });
    const schemaFile = (tool: string) => `/work/gemini-dir/antigravity-cli/mcp/aboard-run/${tool}.json`;
    /** Each call the session started, with the hook's answer to it: the tool it is judged as, and the two runs' verdicts. */
    const started = (file: string) =>
      recorded(file).flatMap((l) => {
        const call = l.msg?.params?.update;
        if (call?.sessionUpdate !== "tool_call") return [];
        const passes = (policy: typeof readOnly) =>
          hookVerdict(policy, antigravityAcpProfile.calls, { name: call.name, args: call.rawInput }) === null;
        const { request } = judgeCall(antigravityAcpProfile, readOnly, call);
        return [[call.name, request.tool, passes(readOnly), passes(none)]];
      });
    /** The permission requests the session made, each with the read-only policy's answer. */
    const asked = (file: string) =>
      recorded(file).flatMap((l) => {
        const call = l.msg?.params?.toolCall;
        return call ? [[call.name, judgeCall(antigravityAcpProfile, readOnly, call).verdict.allow]] : [];
      });

    it("come under their own names when their server is loaded eagerly", () => {
      const file = "acp-run-tools-eager.jsonl";
      const session = recorded(file).find((l) => l.msg?.params?.mcpServers)!;
      expect(session.msg!.params!["_meta"]).toMatchObject({ antigravity: { eagerMcpServers: ["aboard-run"] } });
      expect(started(file)).toEqual([
        ["read_file", "read_file", true, false],
        [`${RUN}git_log`, `${RUN}git_log`, true, false],
        [`${RUN}submit_result`, `${RUN}submit_result`, true, true],
      ]);
      expect(asked(file)).toEqual([
        ["read_file", true],
        [`${RUN}git_log`, true],
        [`${RUN}submit_result`, true],
      ]);
    });

    it("come through call_mcp_tool when it isn't, and are judged as the tools they are", () => {
      const file = "acp-run-tools-lazy.jsonl";
      expect(started(file)).toEqual([
        ["read_file", "read_file", true, false],
        // agy has the model read each tool's schema first, in the run's own gemini dir: refused, and it goes on without.
        ["read_file", "read_file", false, false],
        ["read_file", "read_file", false, false],
        ["call_mcp_tool", `${RUN}git_log`, true, false],
        ["call_mcp_tool", `${RUN}submit_result`, true, true],
      ]);
      expect(failedUpdates(file)).toMatchObject([
        { rawInput: { Path: schemaFile("git_log") } },
        { rawInput: { Path: schemaFile("submit_result") } },
      ]);
      expect(asked(file)).toEqual([
        ["read_file", true],
        ["call_mcp_tool", true],
        ["call_mcp_tool", true],
      ]);
    });
  });
});
