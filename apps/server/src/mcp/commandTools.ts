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
) {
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

export function registerCommandTools(server: McpServer, tc: ToolContext): void {
  for (const command of COMMANDS) {
    if (command.mcp) registerCommandTool(server, tc, command, command.mcp as unknown as CommandTool<never>);
  }
}
