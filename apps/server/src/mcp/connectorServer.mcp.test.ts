import { randomUUID } from "node:crypto";
import { BRAND_REPOSITORY, releaseNotesUrl, SERVER_CHECKSUMS } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CortexUpdateHere } from "../server.ts";
import { boardsServer, stopServers, type BoardsServer } from "../test/boards.ts";
import { TEST_SIGN_IN } from "../test/harness.ts";
import { ownFetch } from "../test/ownFetch.ts";
import { DISK_TEST_TIMEOUT, SERVER_WAIT } from "../test/timeouts.ts";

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

  it("pauses Sail, changes how many agents run, and says it in tools it has", async () => {
    const s = await boardsServer({ signIn: TEST_SIGN_IN });
    const { fleet, sail } = servicesOf(s);
    const { id } = fleet.add({
      instanceId: randomUUID(),
      name: "Engine",
      routes: [{ kind: "socket", deviceId: "engine" }],
    });
    const app = caller(s, "connector");
    expect(await app.call("pause_sail")).toContain("Sail is paused");
    expect(sail.status().paused).toBe(true);
    expect(await app.call("resume_sail")).toBe("Sail goes on.");
    expect(await app.call("resume_sail")).toContain("isn't paused");
    expect(await app.call("set_agent_limits", { max: "2", machine: "engine" })).toContain("Engine: 2, its own limit.");
    expect(sail.machineLimits(id).limits.maxConcurrent).toBe(2);
    const refused = await app.call("set_agent_limits", { max: "default" });
    expect(refused).toMatch(/^! .*one machine: name it/);
    expect(refused).not.toContain("--machine");
    expect(await app.call("backup_status")).toContain("Nothing is backed up");
    expect(await app.call("run_backup")).toMatch(/^! CONFLICT/);
  });

  it("makes a board, and needs to name none for what is the server's with several", async () => {
    const s = await boardsServer({ signIn: TEST_SIGN_IN });
    const app = caller(s, "connector");
    expect(await app.call("create_board", { name: "Home" })).toContain("Home");
    expect(s.host.all().map((b) => b.name)).toContain("Home");
    expect(await app.call("list_boards")).toContain("Home");
    // About no board, so it is no board's answer either.
    expect(await app.call("pause_sail")).not.toContain("Board:");
    expect(await app.call("add_to_backlog", { title: "Paint", general: true })).toMatch(
      /^! VALIDATION: A change has to name it/,
    );
  });

  it("looks for a new version and installs it, naming no command", async () => {
    const release = {
      tag_name: "v1.6.0",
      published_at: "2026-11-01T10:00:00Z",
      html_url: releaseNotesUrl(BRAND_REPOSITORY!, "1.6.0"),
      assets: [{ name: SERVER_CHECKSUMS }],
    };
    const apply = vi.fn<(version: string) => Promise<void>>(() => Promise.resolve());
    const update = {
      install: { nameOf: (version: string) => version, fetch: () => Promise.resolve() },
      shortOfRoom: () => [],
      outcome: () => null,
      told: () => {},
      keep: () => {},
      apply,
    } as unknown as CortexUpdateHere;
    const s = await boardsServer(
      {
        signIn: TEST_SIGN_IN,
        startedBy: "docker",
        pollers: true,
        image: { version: "1.4.0", level: 1, volume: true },
      },
      { updateFetch: () => Promise.resolve(Response.json([release])), appVersion: "1.5.0" },
      { runner: () => null, update },
    );
    const app = caller(s, "connector");
    await s.host.contexts()[0]!.server!.updates()!.refresh();
    expect(await app.call("cortex_version")).toContain("v1.6.0 is out");
    expect(await app.call("cortex_version")).toContain("update_cortex installs it.");
    expect(await app.call("update_cortex", { version: "1.5.5" })).toContain("cortex_version shows what is");
    expect(await app.call("update_cortex")).toContain("cortex_version shows how far it is");
    await vi.waitFor(() => expect(apply).toHaveBeenCalledExactlyOnceWith("1.6.0"), SERVER_WAIT);
  });
});
