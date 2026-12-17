import { execFileSync } from "node:child_process";
import { BRAND } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { loginShellQuote, ownMcpArgs, tmuxSessionName } from "./remoteTerminal.ts";

const posix = process.platform !== "win32";

describe("what a session on a machine needs", () => {
  it.runIf(posix)("quotes text so a login shell reads it back as written", () => {
    for (const text of [`it's`, `back\\slash`, `"quoted" $HOME; rm -rf / \`x\``, `\\'`, ``]) {
      expect(execFileSync("sh", ["-c", `printf %s ${loginShellQuote(text)}`], { encoding: "utf8" })).toBe(text);
    }
  });

  it("names the tmux session for the session's id", () => {
    expect(tmuxSessionName("0b9b8f9e-2a43-4c55-9d3a-6f2c1e7d8a90")).toMatch(/-0b9b8f9e2a43$/);
  });

  it.runIf(posix)("gives Claude Code and Codex the runner's MCP endpoint, decoded on the machine", () => {
    const decode = (args: string) => execFileSync("sh", ["-c", `printf '%s\\n' ${args}`], { encoding: "utf8" });
    const claude = ownMcpArgs("claude", "http://127.0.0.1:4318/mcp")!;
    expect(JSON.parse(decode(claude).split("\n")[1]!)).toEqual({
      mcpServers: { [BRAND.id]: { type: "http", url: "http://127.0.0.1:4318/mcp" } },
    });
    expect(decode(ownMcpArgs("codex", "http://127.0.0.1:4318/mcp")!)).toBe(
      `-c\nmcp_servers.${BRAND.id}.url="http://127.0.0.1:4318/mcp"\n`,
    );
    expect(ownMcpArgs("copilot", "http://127.0.0.1:4318/mcp")).toBeNull();
  });
});
