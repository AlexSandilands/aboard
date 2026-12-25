import { boardServerNames, CLOUD_MCP_NAME, type MachineBoardAccess, PROVIDERS } from "@repo/contracts";

let pasted: string = CLOUD_MCP_NAME;

/**
 * What an agent the user pastes a prompt into calls this board's MCP server (docs/features/mcp.md#connector-names): the
 * name the board suggests registering it under, with the providers that have it under another.
 */
export const pastedMcpName = (): string => pasted;

/** Set from the machines' board access (usePastedMcpName), as prompts are written outside React too. */
export const setPastedMcpName = (name: string): void => {
  pasted = name;
};

/** The names every machine's providers have the board under, as a prompt says them: which one it is pasted into isn't known. */
export function providerBoardNames(machines: readonly MachineBoardAccess[]): string {
  const names = new Map<string, string[]>();
  for (const { provider, name } of machines.flatMap((m) => m.providers)) {
    if (name) names.set(PROVIDERS[provider].label, [...(names.get(PROVIDERS[provider].label) ?? []), name]);
  }
  return boardServerNames([...names].map(([label, own]) => ({ label, names: own })));
}
