import { BRAND } from "../brand.ts";

// What agent apps call the board's MCP server (docs/features/mcp.md#connector-names). One name per server, not per
// board: a call names its board (ADR 0033). A dash, not a space: not every agent's `mcp add` takes one.

/**
 * What the board on this computer was once registered as. Nothing suggests it any more; an old entry of that name is
 * still switched off in the runs the board starts, so a run has exactly one board.
 */
export const LOCAL_MCP_NAME = `${BRAND.id}-local`;

/**
 * The name to register the board under, and what the server calls itself: Cortex's own `/mcp` and this computer's
 * runner alike, as an agent reaches the same boards through either.
 */
export const CLOUD_MCP_NAME = "cortex";

/**
 * The name the board gives its own server in the runs and sessions it starts, over the user's entry of that name; one
 * of theirs for the same board under another name is switched off there, so a run has exactly one board. Tool rules
 * (`mcp__<name>__get_task`) name it, so it stays what it always was.
 */
export const RUN_MCP_NAME = BRAND.id;

/** "on the `cortex` MCP server", for prompts: `name` is what the agent reading it calls the board. */
export const onBoardServer = (name: string): string => `on the ${name} MCP server`;

/**
 * What a prompt calls the board when it isn't known which app will read it, from the names each app has it under:
 * "cortex", or "cortex (cortex-2 in Codex)" where one has another. CLOUD_MCP_NAME when none has it yet.
 */
export function boardServerNames(apps: ReadonlyArray<{ label: string; names: readonly string[] }>): string {
  const has = apps.flatMap(({ label, names }) => {
    const own = [...new Set(names)];
    return own.length > 0 ? [{ label, names: own }] : [];
  });
  const all = has.flatMap((app) => app.names);
  const usual = all.length === 0 || all.includes(CLOUD_MCP_NAME) ? CLOUD_MCP_NAME : all[0]!;
  const others = has
    .filter(({ names }) => names.some((name) => name !== usual))
    .map(({ label, names }) => `${names.join(" or ")} in ${label}`);
  return others.length > 0 ? `${usual} (${others.join(", ")})` : usual;
}

/** `prompt`, naming the board as the agent that gets it has it: for a T3 Code thread, which runs on the user's own setup. */
export const withBoardServerName = (prompt: string, name: string): string =>
  [CLOUD_MCP_NAME, RUN_MCP_NAME].reduce(
    (text, said) => text.replaceAll(onBoardServer(said), () => onBoardServer(name)),
    prompt,
  );
