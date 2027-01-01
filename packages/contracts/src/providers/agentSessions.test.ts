import { describe, expect, it } from "vitest";
import { AgentSessionRef } from "./agentSessions.ts";

const ID = "b76a4a91-3196-48df-a421-9a32d5ac9978";

describe("AgentSessionRef", () => {
  it.each(["not-a-uuid", `${ID}; rm -rf /`, `${ID}&calc`, `"${ID}"`, ""])("rejects session id %j", (sessionId) => {
    expect(AgentSessionRef.safeParse({ harness: "claude-code", sessionId, cwd: "/home/x" }).success).toBe(false);
  });
});
