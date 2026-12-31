import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { commandNamed } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { registerCommandTools } from "./commandTools.ts";
import type { ToolContext } from "./shared.ts";

describe("the tools that commands stand behind", () => {
  it("are offered to whom each command says, and to nobody else", () => {
    const show = commandNamed("tasks show")!;
    const tool = (name: string, agents: boolean, apps: boolean) => ({
      ...show,
      mcp: { ...show.mcp!, name, agents, apps },
    });
    const commands = [
      tool("for_agents", true, false),
      tool("for_apps", false, true),
      tool("for_both", true, true),
      tool("for_nobody", false, false),
      { ...show, mcp: null },
    ];
    const offered = (audience: "agents" | "apps") => {
      const names: string[] = [];
      const server = { registerTool: (name: string) => void names.push(name) } as unknown as McpServer;
      registerCommandTools(server, { ctx: { config: { role: "cortex" } } } as ToolContext, audience, commands);
      return names;
    };
    expect(offered("agents")).toEqual(["for_agents", "for_both"]);
    expect(offered("apps")).toEqual(["for_apps", "for_both"]);
  });
});
