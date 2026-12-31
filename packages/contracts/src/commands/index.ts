import type { z } from "zod";
import { APP_COMMANDS } from "./app.ts";
import { BACKUP_COMMANDS } from "./backup.ts";
import { BOARD_COMMANDS } from "./boards.ts";
import { COMMAND_GROUPS, type Command } from "./define.ts";
import { SERVER_COMMANDS } from "./server.ts";
import { START_COMMANDS } from "./start.ts";
import { TASK_COMMANDS } from "./tasks.ts";

export { COMMAND_GROUPS } from "./define.ts";
export type { Command, CommandFlag, CommandGroup, CommandRight, CommandTool, McpPlace } from "./define.ts";
export * from "./fields.ts";
export * from "./runs.ts";
export * from "./signIn.ts";
export * from "./typed.ts";
export { backupTaskNumber } from "./backup.ts";
export { LOG_LINES_KEPT } from "./server.ts";
export { stepField } from "./tasks.ts";

const LIST = [
  ...START_COMMANDS,
  ...TASK_COMMANDS,
  ...BOARD_COMMANDS,
  ...BACKUP_COMMANDS,
  ...SERVER_COMMANDS,
  ...APP_COMMANDS,
] as const;

type Listed = (typeof LIST)[number];
export type CommandName = Listed["name"];
/** The one named, with the types of its arguments. */
export type CommandNamed<N extends CommandName> = Extract<Listed, { name: N }>;
/** What it is called with. */
export type CommandArgs<N extends CommandName> = z.infer<z.ZodObject<CommandNamed<N>["input"]>>;

/** Every command there is, in the order help lists them. */
export const COMMANDS: readonly Command<CommandName>[] = Object.keys(COMMAND_GROUPS).flatMap((group) =>
  (LIST as readonly unknown[] as readonly Command<CommandName>[]).filter((c) => c.group === group),
);

const byName = new Map(COMMANDS.map((c) => [c.name as string, c]));
export const commandNamed = (name: string): Command<CommandName> | null => byName.get(name) ?? null;

/** The names of the MCP tools that a command stands behind, of the commands `which` picks. */
const toolsWhere = (which: (command: Command) => boolean): readonly string[] =>
  COMMANDS.flatMap((c) => (c.mcp && which(c) ? [c.mcp.name] : []));

export const COMMAND_TOOLS = toolsWhere(() => true);
/** Those the apps the owner talks to are offered. */
export const APP_COMMAND_TOOLS = toolsWhere((c) => c.mcp!.apps);
/** Those that change nothing. */
export const READING_COMMAND_TOOLS = toolsWhere((c) => !c.changes);
