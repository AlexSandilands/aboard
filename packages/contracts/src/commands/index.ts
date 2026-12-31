import type { z } from "zod";
import { ACCOUNT_COMMANDS } from "./accounts.ts";
import { APP_COMMANDS } from "./app.ts";
import { AUTOMATION_COMMANDS } from "./automations.ts";
import { BACKUP_COMMANDS } from "./backup.ts";
import { BOARD_COMMANDS } from "./boards.ts";
import { CORTEX_MOVE_COMMANDS } from "./cortexMoves.ts";
import { COMMAND_GROUPS, type Command, type CommandTool } from "./define.ts";
import { DEVICE_COMMANDS } from "./devices.ts";
import { INSIGHT_COMMANDS } from "./insight.ts";
import { LOOK_COMMANDS } from "./look.ts";
import { MACHINE_COMMANDS } from "./machines.ts";
import { PLAN_COMMANDS } from "./plans.ts";
import { PROJECT_COMMANDS } from "./projects.ts";
import { REVIEW_COMMANDS } from "./reviews.ts";
import { SAIL_COMMANDS } from "./sail.ts";
import { SERVER_COMMANDS } from "./server.ts";
import { SETTINGS_COMMANDS } from "./settings.ts";
import { SKILL_COMMANDS } from "./skills.ts";
import { START_COMMANDS } from "./start.ts";
import { TASK_COMMANDS } from "./tasks.ts";

export { COMMAND_GROUPS } from "./define.ts";
export type {
  Command,
  CommandFlag,
  CommandGroup,
  CommandRight,
  CommandTool,
  McpPlace,
  ToolCondition,
} from "./define.ts";
export * from "./fields.ts";
export * from "./runs.ts";
export * from "./settingRights.ts";
export * from "./signIn.ts";
export * from "./typed.ts";
export { backupTaskNumber } from "./backup.ts";

const LIST = [
  ...START_COMMANDS,
  ...LOOK_COMMANDS,
  ...PROJECT_COMMANDS,
  ...MACHINE_COMMANDS,
  ...DEVICE_COMMANDS,
  ...TASK_COMMANDS,
  ...PLAN_COMMANDS,
  ...REVIEW_COMMANDS,
  ...AUTOMATION_COMMANDS,
  ...SKILL_COMMANDS,
  ...BOARD_COMMANDS,
  ...BACKUP_COMMANDS,
  ...SAIL_COMMANDS,
  ...SETTINGS_COMMANDS,
  ...ACCOUNT_COMMANDS,
  ...INSIGHT_COMMANDS,
  ...SERVER_COMMANDS,
  ...CORTEX_MOVE_COMMANDS,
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

/** The names of the MCP tools of the commands `which` picks. */
const toolsWhere = (which: (command: Command, tool: CommandTool) => boolean): readonly string[] =>
  COMMANDS.flatMap((c) => (c.mcp && which(c, c.mcp) ? [c.mcp.name] : []));

export const COMMAND_TOOLS = toolsWhere(() => true);
/** Those that change nothing. */
export const READING_COMMAND_TOOLS = toolsWhere((c) => !c.changes);
/** Those about the whole server, which no board has to be named for. */
export const SERVER_COMMAND_TOOLS = toolsWhere((c) => c.board === "none");
