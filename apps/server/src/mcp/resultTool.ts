import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { errorResult, textResult } from "./shared.ts";
import type { ResultSlice } from "./runTokens.ts";

// The result slice (docs/features/autopilot.md#the-result-tool): a run's answer handed in as a tool call, for a
// driver whose CLI takes no output schema of its own (Antigravity over ACP). The tool's input schema is the run's
// output schema, so the agent's own CLI checks a call before it is made, and the board checks it again here.

/** The result tool's name, as the run's server serves it. */
export const RESULT_TOOL = "submit_result";

/** The output schema as a zod schema the SDK can list and check calls against, or null when it can't be read. */
function inputSchemaOf(schema: object): z.ZodObject | null {
  try {
    const parsed = z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);
    return parsed instanceof z.ZodObject ? parsed : null;
  } catch {
    return null;
  }
}

/** Registers `submit_result`: a call whose arguments match the output schema becomes the run's answer. */
export function registerResultTool(server: McpServer, slice: ResultSlice): void {
  const schema = inputSchemaOf(slice.schema);
  // Every output schema the board uses has an object at its root; one that doesn't gets no tool, and the run fails
  // for want of an answer rather than taking one unchecked.
  if (!schema) return;
  server.registerTool(
    RESULT_TOOL,
    {
      title: "Hand in your answer",
      description:
        "Hand in this run's answer. Its arguments are the answer itself, in the shape the run asks for: call it " +
        "once, when your work is done, with every required field. A call whose arguments don't match is refused " +
        "with the reason; fix them and call it again. Calling it again replaces the answer you handed in.",
      inputSchema: schema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (args: Record<string, unknown>) => {
      // The SDK has already checked the arguments against the schema; check again so a call it let through on a
      // schema it couldn't hold to (one zod reads more loosely) isn't kept.
      const checked = schema.safeParse(args);
      if (!checked.success) return errorResult(`Not accepted: ${checked.error.message}`);
      slice.box.value = checked.data;
      slice.box.calls += 1;
      return textResult(
        slice.box.calls === 1
          ? "Answer received. Your work is done: end your turn."
          : "Answer received; it replaces the one you handed in before. End your turn.",
      );
    },
  );
}
