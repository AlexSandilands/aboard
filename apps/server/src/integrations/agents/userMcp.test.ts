import { BRAND } from "@repo/contracts";
import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { codexArgs } from "./headlessDrivers.ts";
import { codexUserMcpArgs } from "./userMcp.ts";

let home = "";
afterEach(() => {
  if (home) rmSync(home, { recursive: true, force: true });
  home = "";
});

describe("the user's own MCP servers in each CLI", () => {
  it("holds Codex to the tools named, approving them, and switches every other server off on a read-only run", () => {
    const rules = [
      "mcp__jira__get_issue",
      "mcp__jira__search",
      "mcp__linear",
      `mcp__${BRAND.id}__get_task`,
      "WebFetch",
    ];
    const readOnly = codexUserMcpArgs(rules, { readOnly: true, otherServers: ["jira", "linear", "github", BRAND.id] });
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
    expect(codexUserMcpArgs(["mcp__jira__get_*"], { readOnly: false, otherServers: ["github"] })).toEqual([
      "-c",
      'mcp_servers.jira.default_tools_approval_mode="approve"',
    ]);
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
