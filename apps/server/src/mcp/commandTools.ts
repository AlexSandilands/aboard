import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { COMMANDS, type Command, type CommandArgs, type CommandName, type CommandTool } from "@repo/contracts";
import { actionOf } from "../commands/actions/index.ts";
import { currentRequester } from "../services/requester.ts";
import { directOnCortex, run, textResult, type ToolContext } from "./shared.ts";

// The MCP tools that a command stands behind (ADR 0061): their names, texts and arguments are the list's, and the
// command's own action answers.

/** Where a tool is, for its text: an agent that calls Cortex itself can name no file. */
const placeOf = (tc: ToolContext) => ({ onMachine: !directOnCortex(tc) });

function registerCommandTool(
  server: McpServer,
  tc: ToolContext,
  command: Command<CommandName>,
  tool: CommandTool<never>,
): void {
  const place = placeOf(tc);
  server.registerTool(
    tool.name,
    {
      title: tool.title,
      description: tool.description(place),
      inputSchema: tool.input?.(place) ?? command.input,
      ...(command.changes ? {} : { annotations: { readOnlyHint: true } }),
    },
    (args) =>
      run(async () => {
        const action = actionOf(command.name);
        const on = {
          ...tc,
          caller: {
            agent: true,
            name: tc.actor(),
            requester: currentRequester() ?? { kind: "board" as const, id: null, name: null },
            deviceId: null,
          },
          over: "mcp" as const,
          files: tc.passedOn?.files ?? null,
        };
        const given = args as CommandArgs<CommandName>;
        const data = await action.run(action.prepare ? await action.prepare(given, on) : given, on);
        return textResult(action.text(data, on));
      }),
  );
}

/**
 * Whom a tool is offered to, as its command says: agents at work in a repository (a machine's and a run's too), or the
 * apps the owner talks to (ADR 0035). `commands` is another list in tests.
 */
export function registerCommandTools(
  server: McpServer,
  tc: ToolContext,
  audience: "agents" | "apps",
  commands: ReadonlyArray<Command<CommandName>> = COMMANDS,
): void {
  for (const command of commands) {
    if (command.mcp?.[audience]) {
      registerCommandTool(server, tc, command, command.mcp as unknown as CommandTool<never>);
    }
  }
}
