import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import {
  COMMANDS,
  type Command,
  type CommandArgs,
  type CommandName,
  type CommandTool,
  type McpPlace,
  type ToolCondition,
} from "@repo/contracts";
import type { z } from "zod";
import { actionOf } from "../commands/actions/index.ts";
import type { CommandOn } from "../commands/types.ts";
import { currentRequester } from "../services/requester.ts";
import {
  agentsMayStart,
  directOnCortex,
  isConnector,
  offersTaskImage,
  run,
  textResult,
  type ToolContext,
} from "./shared.ts";

// The MCP tools that a command stands behind (ADR 0061): their names, texts and arguments are the list's, and the
// command's own action answers. Which tools there are is the list's to say too, for agents and for the owner's apps.

export type ToolAudience = "agents" | "apps";

/** Whether a tool is there for this caller: in the list, only when it is called, or not at all. */
type Offer = "listed" | "answers" | "none";

const CONDITIONS: Record<ToolCondition, (tc: ToolContext, audience: ToolAudience) => Offer> = {
  // The service refuses anyone else all the same.
  mayApprove: (tc) => (isConnector() || tc.approves ? "listed" : "none"),
  withoutFiles: (tc) => (offersTaskImage(tc) ? "listed" : "none"),
  severalBoards: (tc) => (tc.severalBoards ? "listed" : "none"),
  // An app passes on the owner's word, so it needs no opt-in of its own.
  agentThreads: (tc, audience) => (audience === "apps" || agentsMayStart(tc) ? "listed" : "answers"),
};

function offerOf(command: Command, tool: CommandTool, tc: ToolContext, audience: ToolAudience): Offer {
  if (!tool[audience]) return "none";
  // The owner let it in for one board alone (ADR 0035).
  if (tc.oneBoard && command.board === "none") return "none";
  const offer = tool.only ? CONDITIONS[tool.only](tc, audience) : "listed";
  return offer === "listed" && tool[audience] === "unlisted" ? "answers" : offer;
}

/** Said to an app on top of what a tool says, since not every app asks before it calls one that says it should. */
const ASK_FIRST =
  "Ask the user first, naming the task or automation, and call it only once they have said yes: the app you run in " +
  "may not ask for you.";

/** The same for what isn't about one task or automation: a setting, or Cortex itself. */
const ASK_FIRST_OF_SERVER =
  "Ask the user first, saying what will change, and call it only once they have said yes: the app you run in may not " +
  "ask for you.";

/** What the client is told of a tool beside its text. */
function annotationsOf(command: Command, tool: CommandTool, { app }: McpPlace): ToolAnnotations | null {
  const reads = !command.changes;
  if (app) {
    // Every tool says whether it reads, changes or can't be undone: an app that is told nothing takes each for one that
    // can't.
    return {
      readOnlyHint: reads,
      ...(reads ? {} : { destructiveHint: tool.askFirst === true }),
      openWorldHint: tool.outside === true,
    };
  }
  if (reads) return { readOnlyHint: true };
  // An agent passing on the owner's yes, whose app may ask about it as well.
  return tool.only === "mayApprove" ? { readOnlyHint: false, destructiveHint: true } : null;
}

function descriptionOf(command: Command, tool: CommandTool, place: McpPlace): string {
  const text = tool.description(place);
  if (!place.app || !tool.askFirst) return text;
  return `${text} ${command.board === "none" ? ASK_FIRST_OF_SERVER : ASK_FIRST}`;
}

function inputOf(command: Command, tool: CommandTool, place: McpPlace): z.ZodRawShape {
  const input = tool.input?.(place) ?? command.input;
  if (!place.app) return input;
  // The Logbook names an app by its credential (server.ts), so an `actor` it passed would be dropped.
  const { actor: _dropped, ...rest } = input;
  return rest;
}

function registerCommandTool(
  server: McpServer,
  tc: ToolContext,
  command: Command<CommandName>,
  tool: CommandTool,
  audience: ToolAudience,
): void {
  // An agent that calls Cortex itself can name no file.
  const place = { onMachine: !directOnCortex(tc), app: audience === "apps" };
  const annotations = annotationsOf(command, tool, place);
  server.registerTool(
    tool.name,
    {
      title: tool.title,
      description: descriptionOf(command, tool, place),
      inputSchema: inputOf(command, tool, place),
      ...(annotations ? { annotations } : {}),
    },
    (args) =>
      run(async () => {
        const action = actionOf(command.name);
        const on: CommandOn = {
          ...tc,
          caller: {
            agent: true,
            name: tc.actor(),
            requester: currentRequester() ?? { kind: "board", id: null, name: null },
            deviceId: null,
          },
          over: "mcp",
          app: place.app,
          files: tc.passedOn?.files ?? null,
        };
        const given = args as CommandArgs<CommandName>;
        const data = await action.run(action.prepare ? await action.prepare(given, on) : given, on);
        return action.toolResult?.(data, on) ?? textResult(action.text(data, on));
      }, tool.hints),
  );
}

/**
 * Registers the tools `audience` is offered, as their commands say: agents at work in a repository (a machine's and a
 * run's too), or the apps the owner talks to (ADR 0035). One that only answers is left out while the client asks what
 * there is, so its definition costs nobody anything. `commands` is another list in tests.
 */
export function registerCommandTools(
  server: McpServer,
  tc: ToolContext,
  audience: ToolAudience,
  commands: ReadonlyArray<Command<CommandName>> = COMMANDS,
): void {
  // A run names the tools it takes (runTools.ts), and is offered what it named.
  const answering = tc.calling === true || tc.fromRun === true;
  for (const command of commands) {
    if (!command.mcp) continue;
    const offer = offerOf(command, command.mcp, tc, audience);
    if (offer === "listed" || (offer === "answers" && answering)) {
      registerCommandTool(server, tc, command, command.mcp, audience);
    }
  }
}
