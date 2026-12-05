import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { antigravityAcpProfile } from "./antigravity.ts";

// What the profile reads from agy's own updates, against sessions recorded on agy 1.5.21.

const FIXTURES = join(import.meta.dirname, "..", "fixtures", "antigravity");

/** The failed tool call updates of a recorded session. */
const failedUpdates = (file: string): unknown[] =>
  readFileSync(join(FIXTURES, file), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { msg?: { params?: { update?: { status?: string } } } })
    .flatMap((l) => (l.msg?.params?.update?.status === "failed" ? [l.msg.params.update] : []));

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
});
