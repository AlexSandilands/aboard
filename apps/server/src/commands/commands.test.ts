import { COMMANDS, COMMAND_TOOLS, commandNamed, LOG_LINES_KEPT } from "@repo/contracts";
import { z } from "zod";
import { describe, expect, it } from "vitest";
import { ACTIONS } from "./actions/index.ts";

describe("the list of commands", () => {
  it("has an action for each command Cortex runs, and none for another", () => {
    const cortex = COMMANDS.filter((c) => c.runs === "cortex").map((c) => c.name);
    expect([...ACTIONS.keys()].toSorted()).toEqual(cortex.toSorted());
  });

  it("asks a question for each command that can wait for a yes", () => {
    const silent = COMMANDS.filter((c) => c.right !== "anyone" && !ACTIONS.get(c.name)?.ask);
    expect(silent.map((c) => c.name)).toEqual([]);
  });

  it("asks a question for each whose arguments decide what it takes", () => {
    const silent = [...ACTIONS].filter(([, action]) => action.right && !action.ask);
    expect(silent.map(([name]) => name)).toEqual([]);
  });

  it("takes a yes said to an agent for changes of settings alone", () => {
    // Decided with the owner (ADR 0056). What always waits for a yes on the board is never among them.
    const spoken = COMMANDS.filter((c) => c.spokenYes);
    expect(spoken.map((c) => c.name).toSorted()).toEqual([
      "models set",
      "projects checks set",
      "projects order",
      "projects set",
      "sail set",
      "settings set",
    ]);
    expect(spoken.filter((c) => c.right !== "agentAsks" || c.mcp !== null)).toEqual([]);
  });

  it("has an agent ask for what only reads where that says who can use Cortex", () => {
    const reading = COMMANDS.filter((c) => c.right !== "anyone" && !c.changes);
    expect(reading.map((c) => c.name).toSorted()).toEqual(["boards export", "devices list", "passkeys list"]);
  });

  const all = COMMANDS.map((command) => [command.name, command] as const);

  it.each(all.filter(([, c]) => c.right !== "anyone"))(
    "holds %s, which can wait for a yes, to the record, on Cortex, and offers it to no agent",
    (_name, command) => {
      expect(command.runs).toBe("cortex");
      // A tool runs at once, so only somebody who passes on the owner's word gets it: their app, or approve_task's agent.
      const { mcp } = command;
      expect(mcp === null || (mcp.askFirst === true && (!mcp.agents || mcp.only === "mayApprove"))).toBe(true);
      // A yes runs what was asked an hour ago, and files aren't kept that long.
      expect(Object.values(command.flags ?? {}).some((flag) => flag?.files)).toBe(false);
    },
  );

  it.each(all.filter(([, c]) => c.mcp !== null))(
    "takes no argument in the tool of %s it doesn't have",
    (_name, command) => {
      for (const onMachine of [true, false]) {
        for (const app of [true, false]) {
          const place = { onMachine, app };
          expect(Object.keys(command.input)).toEqual(
            expect.arrayContaining(Object.keys(command.mcp!.input?.(place) ?? {})),
          );
          expect(command.mcp!.description(place)).toMatch(/\.$/);
        }
      }
    },
  );

  it("gives each tool a name of its own", () => {
    expect(new Set(COMMAND_TOOLS).size).toBe(COMMAND_TOOLS.length);
  });

  it("names each command once", () => {
    expect(new Set(COMMANDS.map((c) => c.name)).size).toBe(COMMANDS.length);
    expect(commandNamed("logs")?.details).toContain(String(LOG_LINES_KEPT));
  });

  it.each(all)("has a text and its arguments right for %s", (_name, command) => {
    const known = Object.keys(command.input);
    expect(known).toEqual(expect.arrayContaining([...(command.positionals ?? [])]));
    expect(known).toEqual(expect.arrayContaining(Object.keys(command.flags ?? {})));
    expect(command.board === "task" ? known : ["task"]).toContain("task");
    const { properties = {} } = z.toJSONSchema(z.object(command.input), { io: "input" });
    expect(Object.keys(properties)).toEqual(known);
    expect(command.summary).toMatch(/^[A-Z].*[^.]$/);
  });
});
