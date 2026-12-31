import { CLOUD_MCP_NAME, type MachineBoardAccess, type ProviderBoardAccess, type ProviderId } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { pastedMcpName, providerBoardNames, setPastedMcpName } from "./serverRole";

const machine = (names: Partial<Record<ProviderId, string | null>>): MachineBoardAccess => ({
  machineId: Object.keys(names).join(),
  machineName: "Laptop",
  needsUpdate: false,
  threadsBlocked: null,
  providers: Object.entries(names).map(([provider, name]): ProviderBoardAccess => ({
    provider: provider as ProviderId,
    state: name ? "connected" : "not-connected",
    name,
    error: null,
    command: null,
    nameUnchecked: false,
    attention: null,
    quiet: false,
  })),
});

describe("what a pasted prompt calls the board", () => {
  afterEach(() => setPastedMcpName(CLOUD_MCP_NAME));

  it("says the provider where Connect had to take another name", () => {
    const second = `${CLOUD_MCP_NAME}-2`;
    const access = [
      machine({ "claude-code": CLOUD_MCP_NAME, codex: second }),
      machine({ "claude-code": CLOUD_MCP_NAME, codex: null }),
    ];
    expect(providerBoardNames(access)).toBe(`${CLOUD_MCP_NAME} (${second} in Codex)`);
    expect(providerBoardNames([])).toBe(CLOUD_MCP_NAME);
    expect(pastedMcpName()).toBe(CLOUD_MCP_NAME);
    setPastedMcpName(providerBoardNames(access));
    expect(pastedMcpName()).toContain(second);
  });
});
