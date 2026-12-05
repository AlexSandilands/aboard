import { BRAND } from "@repo/contracts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { codexArgs } from "./headlessDrivers.ts";
import {
  acpServerOf,
  antigravityAcpServers,
  codexUserMcpArgs,
  listUserMcpServers,
  parseCodexMcpList,
} from "./userMcp.ts";

let home = "";
afterEach(() => {
  if (home) rmSync(home, { recursive: true, force: true });
  home = "";
});

/** A home folder whose agy config has these servers. */
const agyHome = (servers: Record<string, unknown>) => {
  home = mkdtempSync(join(tmpdir(), `${BRAND.id}-user-mcp-`));
  mkdirSync(join(home, ".gemini", "config"), { recursive: true });
  writeFileSync(join(home, ".gemini", "config", "mcp_config.json"), JSON.stringify({ mcpServers: servers }));
  return home;
};

describe("the user's own MCP servers in each CLI", () => {
  it("reads Codex's list, leaving out the switched-off ones", () => {
    expect(
      parseCodexMcpList(
        JSON.stringify([
          { name: "jira", enabled: true },
          { name: "old", enabled: false },
          { name: BRAND.id, enabled: true },
        ]),
      ),
    ).toEqual(["jira", BRAND.id]);
    expect(parseCodexMcpList("not json")).toEqual([]);
  });

  it("reads Antigravity's from its own config, by the names rules use, and never needs its CLI", async () => {
    const userHome = agyHome({
      "my.jira": { command: "jira" },
      off: { command: "x", disabled: true },
    });
    expect(
      await listUserMcpServers("antigravity", {
        cli: null,
        cwd: tmpdir(),
        userHome,
      }),
    ).toEqual(["my_jira"]);
    // A home with no config has none; Copilot is no provider for them.
    expect(
      await listUserMcpServers("antigravity", {
        cli: null,
        cwd: tmpdir(),
        userHome: tmpdir(),
      }),
    ).toEqual([]);
    expect(
      await listUserMcpServers("copilot-cli", {
        cli: null,
        cwd: tmpdir(),
        userHome,
      }),
    ).toBeNull();
  });

  it("hands ACP an agy entry as it is: stdio with its env, http with its headers", async () => {
    expect(
      acpServerOf("jira", {
        command: "jira-mcp",
        args: ["-v", 3],
        env: { T: "x" },
      }),
    ).toEqual({
      name: "jira",
      command: "jira-mcp",
      args: ["-v"],
      env: [{ name: "T", value: "x" }],
    });
    expect(
      acpServerOf("gh", {
        serverUrl: "https://example.com/mcp",
        headers: { A: "b" },
      }),
    ).toEqual({
      type: "http",
      name: "gh",
      url: "https://example.com/mcp",
      headers: [{ name: "A", value: "b" }],
    });
    expect(acpServerOf("bad", {})).toBeNull();
    const userHome = agyHome({
      jira: { command: "jira" },
      off: { command: "x", disabled: true },
    });
    await expect(antigravityAcpServers(userHome, ["off"])).rejects.toThrow(
      'The MCP server "off" isn\'t installed in Antigravity',
    );
  });

  it("holds Codex to the tools named, approving them, and switches every other server off on a read-only run", () => {
    const rules = [
      "mcp__jira__get_issue",
      "mcp__jira__search",
      "mcp__linear",
      `mcp__${BRAND.id}__get_task`,
      "WebFetch",
    ];
    const readOnly = codexUserMcpArgs(rules, {
      readOnly: true,
      otherServers: ["jira", "linear", "github", BRAND.id],
    });
    expect(readOnly).toEqual([
      "-c",
      'mcp_servers.jira.enabled_tools=["get_issue","search"]',
      "-c",
      'mcp_servers.jira.tools.get_issue.approval_mode="approve"',
      "-c",
      'mcp_servers.jira.tools.search.approval_mode="approve"',
      // A whole server can't be held to names: only the tools it marks read-only run.
      "-c",
      "mcp_servers.github.enabled=false",
      "-c",
      `mcp_servers.${BRAND.id}.enabled=false`,
    ]);
    // An edit run keeps every server, as it always has, and approves a whole server's tools.
    expect(
      codexUserMcpArgs(["mcp__jira__get_*"], {
        readOnly: false,
        otherServers: ["github"],
      }),
    ).toEqual(["-c", 'mcp_servers.jira.default_tools_approval_mode="approve"']);
  });

  it("gives an automation's edit run on Codex the approvals, and keeps its config", () => {
    const args = codexArgs({
      access: "edit",
      budgetUsd: 1,
      sessionId: "",
      model: null,
      defaultBranch: "main",
      tools: ["mcp__linear__get_issue"],
    });
    expect(args.join(" ")).toContain('mcp_servers.linear.tools.get_issue.approval_mode="approve"');
    expect(args).not.toContain("--ignore-user-config");
    expect(args).toEqual(expect.arrayContaining(["--sandbox", "danger-full-access"]));
  });
});
