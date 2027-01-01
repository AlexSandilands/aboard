import { afterEach, describe, expect, it } from "vitest";
import { boardsServer, stopServers, type BoardsServer } from "../test/boards.ts";
import { TEST_SIGN_IN } from "../test/harness.ts";
import { ownFetch } from "../test/ownFetch.ts";
import { DISK_TEST_TIMEOUT } from "../test/timeouts.ts";

// What an app the owner talks to does for the server itself: backups, Sail, its limits, a new version, a new board
// (docs/features/mcp.md#the-connector). A board's own tools are in connector.mcp.test.ts.

afterEach(stopServers);

const servicesOf = (s: BoardsServer) => s.host.contexts()[0]!.services;

/** Calls over /mcp with a new credential of this kind. */
function caller(s: BoardsServer, kind: "connector" | "client", at = "/mcp") {
  const { token } = servicesOf(s).devices.add({ kind, name: kind });
  const rpc = async (method: string, params: unknown) => {
    const res = await ownFetch(`${s.server.url}${at}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
    });
    return ((await res.json()) as { result: unknown }).result;
  };
  return {
    names: async () => ((await rpc("tools/list", {})) as { tools: Array<{ name: string }> }).tools.map((t) => t.name),
    call: async (name: string, args: Record<string, unknown> = {}) => {
      const { content, isError = false } = (await rpc("tools/call", { name, arguments: args })) as {
        content: Array<{ text: string }>;
        isError?: boolean;
      };
      return `${isError ? "! " : ""}${content.map((c) => c.text).join("\n")}`;
    },
  };
}

const SERVER_TOOLS = [
  "backup_status",
  "cortex_version",
  "create_board",
  "pause_sail",
  "resume_sail",
  "run_backup",
  "set_agent_limits",
  "update_cortex",
];

describe("the owner's app on the server itself", { timeout: DISK_TEST_TIMEOUT }, () => {
  it("is offered its tools, and a coding agent isn't, whether it looks or calls", async () => {
    const s = await boardsServer({ signIn: TEST_SIGN_IN });
    const app = caller(s, "connector");
    const agent = caller(s, "client");
    expect(await app.names()).toEqual(expect.arrayContaining(SERVER_TOOLS));
    expect((await agent.names()).filter((name) => SERVER_TOOLS.includes(name))).toEqual([]);
    for (const name of SERVER_TOOLS) expect(await agent.call(name, { name: "X", max: "1" })).toContain("not found");
    expect(servicesOf(s).sail.status().paused).toBe(false);
  });

  it("does nothing to the server for an app let in for one board", async () => {
    const s = await boardsServer({ signIn: TEST_SIGN_IN });
    const app = caller(s, "connector", `/b/${s.host.all()[0]!.id}/mcp`);
    const names = await app.names();
    expect(names).toContain("board_overview");
    expect(names.filter((name) => SERVER_TOOLS.includes(name))).toEqual([]);
    expect(await app.call("pause_sail")).toContain("not found");
    expect(servicesOf(s).sail.status().paused).toBe(false);
  });
});
