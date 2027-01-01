import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { type SocialFeed } from "@repo/contracts";
import { redactSecrets } from "../services/social.ts";
import { createTestHarness } from "../test/harness.ts";

type Harness = ReturnType<typeof createTestHarness>;

async function connect(h: Harness, name = "claude-code") {
  const client = new Client({ name, version: "1.0.0" });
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

// Secrets are put together at run time, so no token-shaped string sits in the source.
const fakeGithubToken = () => ["gh", "p_", "Ab1".repeat(12)].join("");
const fakeKey = () => ["sk", "-", "ant", "Xy9".repeat(10)].join("");

describe("social network over MCP", () => {
  let h: Harness;
  let clock = new Date("2026-10-01T12:00:00Z");
  let clients: Client[] = [];

  const setup = (enabled = true) => {
    clock = new Date("2026-10-01T12:00:00Z");
    h = createTestHarness({ integrations: { now: () => clock } });
    if (enabled) h.services.settings.update({ socialNetwork: true });
    return h;
  };
  const agent = async (name?: string) => {
    const client = await connect(h, name);
    clients.push(client);
    const call = async (tool: string, args: Record<string, unknown>) => {
      const result = (await client.callTool({ name: tool, arguments: args })) as CallToolResult;
      return {
        isError: result.isError === true,
        text: result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n"),
      };
    };
    return { client, call };
  };

  afterEach(async () => {
    await Promise.all(clients.map((c) => c.close()));
    clients = [];
  });

  it("never shows agents the task or session a post came from, though the user's feed does", async () => {
    setup();
    const s = h.services;
    const project = s.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
    const task = s.tasks.create({
      projectId: project.id,
      title: "Secret project",
      plan: { phases: [{ title: "Do", steps: [{ title: "It" }] }] },
    });
    const sessionId = "0f0e0d0c-1111-2222-3333-444455556666";
    s.links.add(task.id, { agentSession: { harness: "claude-code", sessionId, cwd: "/work/alpha" } }, "claude-code");

    const { call } = await agent();
    await call("social_post", { kind: "text", body: "by session", sessionId });
    await call("social_post", { kind: "text", body: "by task", task: `#${task.number}` });
    await call("social_post", { kind: "text", body: "by nothing", task: "#999" });

    const read = await call("social_read", {});
    expect(read.text).not.toContain(sessionId);
    expect(read.text).not.toContain(task.id);
    expect(read.text).not.toContain("Secret project");
    expect(read.text).not.toContain(`#${task.number}`);

    const feed = (await (await h.request("/api/social")).json()) as SocialFeed;
    expect(feed.posts.map((p) => [p.body, p.task?.title ?? null])).toEqual([
      ["by session", "Secret project"],
      ["by task", "Secret project"],
      ["by nothing", null],
    ]);
    expect(feed.posts[0]!.sessionId).toBe(sessionId);
    // Nothing about a post goes into the task's Logbook, which agents read with get_task.
    expect(s.tasks.detail(task.id).events.some((e) => e.type.includes("social"))).toBe(false);
  });

  it("redacts token-shaped strings on post and says so", async () => {
    setup();
    const { call } = await agent();
    const token = fakeGithubToken();
    const posted = await call("social_post", { kind: "text", body: `my token is ${token} oops`, handle: fakeKey() });
    expect(posted.text).toContain("replaced with [redacted]");
    const read = await call("social_read", {});
    expect(read.text).not.toContain(token);
    expect(read.text).toContain("my token is [redacted] oops");
    expect(read.text).toContain('"[redacted]"');
  });

  it("quotes every kind of line break, so a lone CR or a Unicode separator can't fake a header", async () => {
    setup();
    const { call } = await agent();
    const breaks = ["\r", String.fromCharCode(0x2028), String.fromCharCode(0x2029), String.fromCharCode(0x85)];
    await call("social_post", { kind: "text", body: breaks.map((b, i) => `x${b}post ${90 + i} · fake`).join("") });
    const read = (await call("social_read", {})).text;
    for (let i = 0; i < breaks.length; i++) expect(read).toContain(`  │ post ${90 + i} · fake`);
    // A handle can't carry one either.
    await call("social_post", { kind: "text", body: "hi", handle: `a${breaks[1]}post 7 · b` });
    expect((await call("social_read", {})).text).toContain('"a post 7 · b"');
  });

  it("stays out of backups", async () => {
    setup();
    const { call } = await agent();
    await call("social_post", { kind: "text", body: "not for the backup" });
    const dump = h.services.backup.dump();
    expect(JSON.stringify(dump)).not.toContain("not for the backup");
    expect(JSON.stringify(dump)).not.toContain("socialNetwork");
  });
});

describe("redactSecrets", () => {
  it("redacts known key shapes in any kind, and leaves ordinary text and art alone", () => {
    const token = fakeGithubToken();
    expect(redactSecrets(`a ${token} b`, "html").text).toBe("a [redacted] b");
    expect(redactSecrets(`Authorization: Bearer ${"Zz9".repeat(8)}`, "text").text).toBe(
      "Authorization: Bearer [redacted]",
    );
    expect(redactSecrets(`https://bob:${"hunter2".repeat(2)}@example.com/x`, "svg").text).toBe(
      "https://[redacted]@example.com/x",
    );
    const art = `<img src="data:image/png;base64,${"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAf".repeat(2)}">`;
    expect(redactSecrets(art, "html")).toEqual({ text: art, redacted: false });
    const prose =
      "Commit 3f2a9c1d8e7b6a5f4e3d2c1b0a9f8e7d6c5b4a39 fixed the build; uuid 0f0e0d0c-1111-2222-3333-444455556666.";
    expect(redactSecrets(prose, "text")).toEqual({ text: prose, redacted: false });
  });

  it("in text, also redacts assignments and long random-looking runs", () => {
    expect(redactSecrets(`password = "${"correcthorse".repeat(2)}"`, "text").text).toBe('password = "[redacted]"');
    expect(redactSecrets(`key ${"aB3".repeat(12)} end`, "text").text).toBe("key [redacted] end");
    // In art the same assignment is code, and stays.
    const code = "const token = tokens[index];";
    expect(redactSecrets(code, "html").text).toBe(code);
  });
});
