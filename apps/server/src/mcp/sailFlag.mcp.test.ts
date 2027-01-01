import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startPlanned } from "../sail/automations/startPlanned.ts";
import { createTestHarness } from "../test/harness.ts";

type Harness = ReturnType<typeof createTestHarness>;

async function connect(h: Harness) {
  const client = new Client({ name: "planner", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("http://127.0.0.1:4317/mcp"), {
    fetch: (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const headers = new Headers(init?.headers);
      headers.set("host", "127.0.0.1:4317");
      return Promise.resolve(h.request(url.pathname + url.search, { ...init, headers }));
    },
  });
  await client.connect(transport);
  return client;
}

describe("the Sail flag over MCP", () => {
  let h: Harness;
  let agent: Client;

  beforeEach(async () => {
    h = createTestHarness({ integrations: { automations: [startPlanned] } });
    agent = await connect(h);
  });
  afterEach(async () => {
    await agent.close();
    h.db.close();
  });

  it("gives agents no way to change Sail's own settings", async () => {
    const { tools } = await agent.listTools();
    // Retrying a run lifts no limit (the engine still decides), so it is the one Sail tool agents get.
    expect(tools.filter((t) => /sail|pause|resume/i.test(t.name)).map((t) => t.name)).toEqual(["retry_sail_run"]);
    const instructions = agent.getInstructions() ?? "";
    expect(instructions).toContain("Sail's own settings are the user's alone");
  });
});
