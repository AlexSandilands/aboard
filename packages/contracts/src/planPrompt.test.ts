import { describe, expect, it } from "vitest";
import { onBoardServer, RUN_MCP_NAME } from "./access/connectors.ts";
import { pastedPlanPrompt, planTasksPrompt } from "./planPrompt.ts";

const tasks = [1, 2].map((number) => ({
  id: `0a54048e-6927-4cf7-b070-aea7cd3801c${number}`,
  number,
  title: `Task ${number}`,
}));

describe("pastedPlanPrompt", () => {
  // T3 Code's thread and a CLI the board gives an id are told they are linked already; Codex to link its own session.
  it.each(["t3-code", "claude-code", "codex"] as const)("is one for any agent, from the message of %s", (startedIn) => {
    const mcpName = "cortex (board in Codex)";
    const asked = {
      project: { id: "p", title: "App" },
      tasks: tasks as never,
      skill: { source: "builtin" as const },
      boardUrl: "http://board",
    };
    const launched = planTasksPrompt({ ...asked, mcpName: RUN_MCP_NAME, startedIn });
    const standalone = planTasksPrompt({ ...asked, mcpName });
    const pasted = (prompt: string) => pastedPlanPrompt(prompt, { tasks, startedIn, mcpName });
    expect(launched).not.toBe(standalone);
    expect(pasted(launched)).toBe(standalone);

    const mine = (prompt: string) =>
      `Start with #2.\n${prompt.replace("How to plan:", "How I want it:")}\nKeep it short.`;
    expect(pasted(mine(launched))).toBe(mine(standalone));
    // Changed on the very line that says it is linked.
    const shortened = pasted(launched.replace("never list your environment", "list nothing"));
    expect(shortened).not.toContain("already linked");
    expect(shortened).toContain(onBoardServer(mcpName));
  });
});
