import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SELF_LINK_WHEN } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createTestHarness } from "../test/harness.ts";

// An agent calling Cortex itself can't link its own session or attach a screenshot by path; one calling its machine's
// runner can. Each is told only what it can do, in the instructions and in the tools it lists.

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function connect(role: "cortex" | "runner") {
  const h = createTestHarness({ role });
  const port = role === "cortex" ? 4317 : 4318;
  const client = new Client({ name: "claude-code", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    fetch: (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const headers = new Headers(init?.headers);
      headers.set("host", `127.0.0.1:${port}`);
      if (role === "cortex") headers.set("authorization", `Bearer ${h.credential}`);
      return Promise.resolve(h.request(url.pathname + url.search, { ...init, headers }));
    },
  });
  await client.connect(transport);
  closers.push(() => client.close());
  const { tools } = await client.listTools();
  const tool = (name: string) => {
    const found = tools.find((t) => t.name === name);
    if (!found) throw new Error(`no ${name}`);
    return found;
  };
  const property = (name: string, field: string): string => {
    const schema: { description?: unknown } | undefined = tool(name).inputSchema.properties?.[field];
    return typeof schema?.description === "string" ? schema.description : "";
  };
  return {
    instructions: client.getInstructions() ?? "",
    names: tools.map((t) => t.name),
    tool,
    property,
    text: JSON.stringify(tools),
  };
}

describe("what an agent is told about linking itself and screenshots", () => {
  it("on Cortex: no self-link or image paths, in the instructions or the tools", async () => {
    const cortex = await connect("cortex");
    expect(cortex.instructions).not.toContain(SELF_LINK_WHEN);
    expect(cortex.instructions).not.toContain("images: [absolute paths]");
    expect(cortex.instructions).toContain("put them in the PR's description");
    expect(cortex.instructions).toContain("Don't link your own session or thread");

    const link = cortex.tool("link").description ?? "";
    expect(link).not.toContain(SELF_LINK_WHEN);
    expect(link).toContain("Don't link your own session or T3 thread here");
    expect(link).toContain("PR"); // PRs and tickets are still linked here
    expect(cortex.property("link", "agentSession")).toContain("NEEDS_RUNNER");

    // Every argument too: a bare thread id, the caller's own thread or session, a path to read.
    expect(link).not.toContain("a T3 thread ID");
    expect(cortex.property("link", "value")).not.toContain("the board adds the environment");
    expect(cortex.property("link", "t3Thread")).not.toContain("bare thread id");
    expect(cortex.property("link", "t3Thread")).toContain("Not your own");
    expect(cortex.tool("create_epic").description).not.toContain("Link the T3 thread");
    expect(cortex.tool("move_task").description).not.toContain("how to link your own session");
    for (const name of ["add_to_backlog", "create_task", "create_epic"]) {
      expect(cortex.tool(name).description).not.toContain("your thread id");
      expect(cortex.property(name, "links")).not.toContain("T3 thread id");
      expect(cortex.property(name, "t3Thread")).not.toContain("bare thread id");
    }
    expect(cortex.tool("get_task").description).not.toContain("absolute file paths");
    expect(cortex.tool("get_task").description).not.toContain("your own session or thread");
    expect(cortex.tool("get_task").description).toContain("get_task_image");
    expect(cortex.names).toContain("get_task_image");

    const step = cortex.tool("update_step").description ?? "";
    expect(step).not.toContain("absolute paths of PNG");
    expect(step).toContain("put screenshots in the PR");
    expect(cortex.property("update_step", "images")).toContain("NEEDS_RUNNER");
    // No harness's session id variable: there is nothing here to look one up for.
    expect(cortex.text).not.toContain("$ANTIGRAVITY_CONVERSATION_ID");
  });

  it("through a runner: how to link itself and attach screenshots by path", async () => {
    const runner = await connect("runner");
    expect(runner.instructions).toContain(SELF_LINK_WHEN);
    expect(runner.instructions).toContain("images: [absolute paths]");
    expect(runner.instructions).not.toContain("put them in the PR's description");

    expect(runner.tool("link").description).toContain(SELF_LINK_WHEN);
    expect(runner.tool("link").description).not.toContain("Don't link your own session");
    expect(runner.tool("update_step").description).toContain("absolute paths of PNG");
    expect(runner.property("update_step", "images")).toContain("Absolute paths of image files");
    expect(runner.property("link", "value")).toContain("T3 thread ID");
    expect(runner.property("link", "t3Thread")).toContain("bare thread id");
    expect(runner.tool("add_to_backlog").description).toContain("your thread id");
    expect(runner.property("create_task", "links")).toContain("T3 thread id");
    expect(runner.tool("get_task").description).toContain("absolute file paths");
    // It gets each image as a file.
    expect(runner.names).not.toContain("get_task_image");
    expect(runner.text).not.toContain("get_task_image");
    expect(runner.tool("create_epic").description).toContain("Link the T3 thread");
    expect(runner.tool("move_task").description).toContain("how to link your own session");
    // Every harness's session id variable is named, and none is left unfilled.
    expect(runner.text).toContain("$ANTIGRAVITY_CONVERSATION_ID");
    expect(runner.text).not.toContain("$null");
  });
});
