import { describe, expect, it } from "vitest";
import { boardServerNames, CLOUD_MCP_NAME, onBoardServer, RUN_MCP_NAME, withBoardServerName } from "./connectors.ts";

const SECOND = `${CLOUD_MCP_NAME}-2`;

describe("what a prompt calls the board", () => {
  it("is the suggested name, with the apps that have it under another", () => {
    expect(boardServerNames([])).toBe(CLOUD_MCP_NAME);
    expect(boardServerNames([{ label: "Codex", names: [] }])).toBe(CLOUD_MCP_NAME);
    const claude = { label: "Claude Code", names: [CLOUD_MCP_NAME, CLOUD_MCP_NAME] };
    expect(boardServerNames([claude])).toBe(CLOUD_MCP_NAME);
    expect(boardServerNames([claude, { label: "Codex", names: [SECOND] }])).toBe(
      `${CLOUD_MCP_NAME} (${SECOND} in Codex)`,
    );
    // One app on two machines.
    expect(boardServerNames([{ label: "Codex", names: [SECOND, CLOUD_MCP_NAME] }])).toBe(
      `${CLOUD_MCP_NAME} (${SECOND} or ${CLOUD_MCP_NAME} in Codex)`,
    );
  });

  it("is the one name every app has, where none has the suggested one", () => {
    expect(boardServerNames([{ label: "Codex", names: [SECOND] }])).toBe(SECOND);
  });

  it("is put into a prompt written for either server name, and nowhere else in it", () => {
    const prompt = (name: string) => `Use get_task ${onBoardServer(name)}, in the cortex folder.`;
    for (const said of [CLOUD_MCP_NAME, RUN_MCP_NAME]) {
      expect(withBoardServerName(prompt(said), "$& mine")).toBe(prompt("$& mine"));
    }
  });
});
